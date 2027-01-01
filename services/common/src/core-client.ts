import * as net from "node:net";
import { type CoreEffect, type CoreMessage, core, type Engine, type EngineOptions } from "./core";

/**
 * A headless HQChat client on the Rust core: the Node shell around the core's
 * Engine (docs/architecture/core-wiring.md). The engine decides everything —
 * sign-in, the friend graph, the broker session, the ratchet — and this class
 * only carries out its effects: HTTP through fetch, the broker connection over
 * a TCP socket (hqn/1) or a WebSocket, one timer, and events for the program
 * on top (the bot, the scenarios).
 */
export interface CoreClientOptions extends EngineOptions {
  /** Where WSS connections go instead of `${serverUrl}/mqtt`: a stack whose
   *  broker listens elsewhere (local runs, the bot's private path). */
  wssUrl?: string;
  /** Where the gateway's WebSocket is, instead of the path the server names
   *  on its own domain: a stack with no web server in front of the gateway
   *  (local runs), or a relay in front of it. */
  sealedWsUrl?: string;
  /** Where hqn/1 connections go instead of the gateway the server names: a
   *  relay in front of it (the shape recorder, test/shape). Noise still checks
   *  the gateway's key, so a relay can carry the bytes and nothing more. */
  tcpVia?: { host: string; port: number };
  /** The origin hide bodies are posted to instead of `serverUrl`: a stack
   *  with no web server to hand the carrier's path to the gateway (local
   *  runs). The path stays the one the core names. */
  hideVia?: string;
  /** Named to the engine as the network, so a failed hqn/1 is remembered per network. */
  network?: string;
  /** Bound on each HTTP request. */
  httpTimeoutMs?: number;
  log?: (line: string) => void;
}

type Conn = { write: (b: Buffer) => void; close: () => void };

const NO_BODY = Buffer.alloc(0);

/**
 * Which handler an added message goes to: a friend's, a group's, or none for
 * one this client sent. A group's message carries its writer as `peer`, so it
 * must never reach the handler for a friend's: an echo or an answer would go
 * to that writer in private.
 */
export function inboxOf(m: CoreMessage): "friend" | "group" | null {
  if (m.outgoing) return null;
  return m.group ? "group" : "friend";
}

/** Where a link is opened: a TCP address, or a WebSocket URL. */
export type Dial = { kind: "tcp"; host: string; port: number } | { kind: "ws"; url: string };

/**
 * Where the link the core asked for is opened. The core's own choice, unless
 * the stack says otherwise: a relay in front of the gateway, or a stack with
 * no web server, where the broker's WebSocket (`/mqtt`) and the gateway's
 * (any other path) each have an address of their own.
 */
export function dialOf(
  e: Pick<CoreEffect, "transport" | "host" | "port" | "url">,
  o: Pick<CoreClientOptions, "tcpVia" | "wssUrl" | "sealedWsUrl">,
): Dial {
  if (e.transport === "tcp") return { kind: "tcp", ...(o.tcpVia ?? { host: e.host!, port: e.port! }) };
  const brokers = new URL(e.url!).pathname === "/mqtt";
  return { kind: "ws", url: (brokers ? o.wssUrl : o.sealedWsUrl) ?? e.url! };
}

/**
 * Posts one body of the hide carrier and returns what came back; status 0
 * when nothing did within `waitMs`. Bytes out, bytes back: no authorization,
 * no cookie, nothing that names the client.
 */
export async function postBody(url: string, body: Buffer, waitMs: number): Promise<{ status: number; body: Buffer }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(waitMs),
    });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  } catch {
    return { status: 0, body: NO_BODY };
  }
}

/** The bytes a command put on the wire: the bodies of its writes. */
export function wireBytes(effects: readonly CoreEffect[]): number {
  return effects.reduce((n, e) => (e.kind === "write" ? n + (e.body?.length ?? 0) : n), 0);
}

export class CoreClient {
  readonly engine: Engine;
  private readonly conns = new Map<number, Conn>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private unreachable = false;
  private readonly messageHandlers: ((m: CoreMessage) => void)[] = [];
  private readonly groupHandlers: ((m: CoreMessage) => void)[] = [];
  private readonly effectHandlers: ((e: CoreEffect) => void)[] = [];

  constructor(private readonly o: CoreClientOptions) {
    this.engine = new core.Engine(o);
  }

  /** The device key to keep for the next run; null before an identity exists. */
  get deviceKey(): Buffer | null {
    return this.engine.deviceKey;
  }

  /** Called for every message from a friend, once it is opened and stored. */
  onMessage(fn: (m: CoreMessage) => void): void {
    this.messageHandlers.push(fn);
  }

  /** Called for every message a member wrote to a group this client is in. */
  onGroupMessage(fn: (m: CoreMessage) => void): void {
    this.groupHandlers.push(fn);
  }

  /** Called for every effect after it is carried out (friends, invites, statuses, …). */
  onEffect(fn: (e: CoreEffect) => void): void {
    this.effectHandlers.push(fn);
  }

  /** Signs in and connects, or asks for an unlock first. */
  start(): void {
    this.stopped = false;
    this.run(() => this.engine.start(Date.now(), this.o.network ?? "server"));
  }

  /** Sends `text` to `peer`; returns the message id. */
  send(peer: string, text: string): string {
    const effects = this.engine.sendText(peer, text, Date.now());
    const added = effects.find((e) => e.kind === "messageAdded")?.message?.msgId;
    this.handle(effects);
    if (!added) throw new Error("the core accepted the message without adding it");
    return added;
  }

  /**
   * Sends `text` to a group. Returns the message id, how many members it was
   * sealed for, and the bytes this call put on the wire: every copy when the
   * link is up and the pace allows, fewer otherwise.
   */
  sendGroup(group: string, text: string): { msgId: string; recipients: number; bytes: number } {
    const effects = this.engine.sendGroupText(group, text, Date.now());
    const added = effects.find((e) => e.kind === "messageAdded")?.message;
    this.handle(effects);
    if (!added) throw new Error("the core accepted the message without adding it");
    return { msgId: added.msgId, recipients: added.recipients ?? 0, bytes: wireBytes(effects) };
  }

  /** Runs an engine command and carries out what it returns. */
  run(command: () => CoreEffect[]): void {
    let effects: CoreEffect[];
    try {
      effects = command();
    } catch (e) {
      this.o.log?.(`core: ${(e as Error).message}`);
      return;
    }
    this.handle(effects);
  }

  /**
   * false acts as a device that lost its network: every dial and request
   * fails, so what friends send waits in the broker's offline queue; true
   * brings it back the way a network change would, without the backoff.
   */
  setReachable(reachable: boolean): void {
    if (this.unreachable === !reachable) return;
    this.unreachable = !reachable;
    const network = reachable ? (this.o.network ?? "server") : "unreachable";
    this.run(() => this.engine.onNetworkChanged(network, Date.now()));
  }

  /** Closes every connection and stops the timer; the engine keeps its state. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const c of this.conns.values()) c.close();
    this.conns.clear();
  }

  private handle(effects: CoreEffect[]): void {
    // Every write first, in the order the core sealed them: a handler that
    // answers inline must not put its reply on the wire ahead of this batch's
    // frames (a ratchet step's first message among them, which the peer needs
    // before anything later on that chain opens).
    for (const e of effects) this.carryOut(e);
    for (const e of effects) {
      if (e.kind === "messageAdded" && e.message) {
        const inbox = inboxOf(e.message);
        const handlers = inbox === "friend" ? this.messageHandlers : inbox === "group" ? this.groupHandlers : [];
        for (const fn of handlers) fn(e.message);
      }
      for (const fn of this.effectHandlers) fn(e);
    }
  }

  private carryOut(e: CoreEffect): void {
    switch (e.kind) {
      case "http":
        if (this.unreachable) setImmediate(() => this.run(() => this.engine.onHttp(e.req!, 0, NO_BODY, Date.now())));
        else void this.http(e);
        return;
      case "carry":
        if (this.unreachable) setImmediate(() => this.run(() => this.engine.onHttp(e.req!, 0, NO_BODY, Date.now())));
        else void this.carry(e);
        return;
      case "open":
        if (this.stopped) return;
        if (this.unreachable) setImmediate(() => this.run(() => this.engine.onClosed(e.conn!, "failed", Date.now())));
        else this.open(e);
        return;
      case "write":
        this.conns.get(e.conn!)?.write(e.body ?? NO_BODY);
        return;
      case "close": {
        // The engine closed it itself: no onClosed back.
        const c = this.conns.get(e.conn!);
        this.conns.delete(e.conn!);
        c?.close();
        return;
      }
      case "timer":
        this.schedule(e.at!);
        return;
      case "needUnlock":
        // Headless: the device key is a software key held by this process.
        this.run(() => this.engine.unlock(Date.now()));
        return;
      case "dropped":
        this.o.log?.(`dropped: ${e.reason}`);
        return;
      case "storageFailed":
        this.o.log?.(`storage failed: ${e.reason}`);
        return;
      case "actionFailed":
        this.o.log?.(`${e.action} failed: ${e.status} ${e.code}`);
        return;
      default:
        return;
    }
  }

  private async http(e: CoreEffect): Promise<void> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (e.authorization) headers.authorization = `Bearer ${e.authorization}`;
    let status = 0;
    let body = NO_BODY;
    try {
      const res = await fetch(`${this.o.serverUrl}${e.path}`, {
        method: e.method ?? "GET",
        headers,
        ...(e.method === "GET" ? {} : { body: new Uint8Array(e.body ?? NO_BODY) }),
        signal: AbortSignal.timeout(this.o.httpTimeoutMs ?? 15_000),
      });
      status = res.status;
      body = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      // Unreachable: the engine reads status 0 as "could not reach the server".
      this.o.log?.(`${e.method} ${e.path}: ${(err as Error).message}`);
    }
    this.run(() => this.engine.onHttp(e.req!, status, body, Date.now()));
  }

  /** One body of the hide carrier; the engine reads the answer, or status 0 for none. */
  private async carry(e: CoreEffect): Promise<void> {
    const wait = e.waitMs ?? this.o.httpTimeoutMs ?? 15_000;
    const answer = await postBody(`${this.o.hideVia ?? this.o.serverUrl}${e.path}`, e.body ?? NO_BODY, wait);
    this.run(() => this.engine.onHttp(e.req!, answer.status, answer.body, Date.now()));
  }

  private open(e: CoreEffect): void {
    const id = e.conn!;
    const closed = (reason: string) => {
      if (!this.conns.has(id)) return;
      this.conns.delete(id);
      this.run(() => this.engine.onClosed(id, reason, Date.now()));
    };
    const to = dialOf(e, this.o);
    if (to.kind === "tcp") {
      const sock = net.connect({ host: to.host, port: to.port, noDelay: true });
      let failed = false;
      sock.on("connect", () => this.run(() => this.engine.onOpened(id, Date.now())));
      sock.on("data", (chunk: Buffer) => this.run(() => this.engine.onBytes(id, chunk, Date.now())));
      sock.on("error", (err) => {
        failed = true;
        this.o.log?.(`tcp ${to.host}:${to.port}: ${err.message}`);
      });
      sock.on("close", () => closed(failed ? "failed" : "remote"));
      this.conns.set(id, { write: (b) => sock.write(b), close: () => sock.destroy() });
      return;
    }
    const ws = new WebSocket(to.url, ["mqtt"]);
    ws.binaryType = "arraybuffer";
    let failed = false;
    ws.onopen = () => this.run(() => this.engine.onOpened(id, Date.now()));
    ws.onmessage = (m) => {
      const bytes = Buffer.from(m.data as ArrayBuffer);
      this.run(() => this.engine.onBytes(id, bytes, Date.now()));
    };
    ws.onerror = () => {
      failed = true;
    };
    ws.onclose = () => closed(failed ? "failed" : "remote");
    // A Buffer's bytes are an ArrayBuffer's here; its type allows a shared one, which a socket does not take.
    this.conns.set(id, { write: (b) => ws.send(b as Uint8Array<ArrayBuffer>), close: () => ws.close() });
  }

  private schedule(at: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    // setTimeout holds at most 2^31 - 1 ms; the engine re-arms when woken early.
    const wait = Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run(() => this.engine.tick(Date.now()));
    }, wait);
  }
}
