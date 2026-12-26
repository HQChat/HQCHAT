/**
 * The wire recorder: TCP relays that stand between a client and the stack and
 * write down what someone watching the network would see of each connection —
 * which way, how many bytes, when. The bytes pass through untouched and are
 * never kept: the record holds sizes and times only.
 *
 * It needs no packet-capture rights, so it runs wherever the scenarios run. On
 * a local stack nothing is inside TLS, so what the relay sees on the WebSocket
 * path is what the CDN that ends TLS in production sees; `markers` look for
 * strings that should not be readable there.
 */

import * as net from "node:net";
import { performance } from "node:perf_hooks";

/** `up` is client to server. */
export type Dir = "up" | "down";

export interface Chunk {
  kind: "chunk";
  /** Milliseconds on the recorder's clock. */
  t: number;
  /** The relay's name, such as `a.broker`. */
  flow: string;
  /** The connection, numbered across all relays. */
  conn: number;
  dir: Dir;
  bytes: number;
}

export interface Opened {
  kind: "open";
  t: number;
  flow: string;
  conn: number;
}

export interface Closed {
  kind: "close";
  t: number;
  flow: string;
  conn: number;
}

/** A step boundary the scenario leaves in the record. */
export interface Mark {
  kind: "mark";
  t: number;
  label: string;
}

/** A marker read in a connection's bytes: once per connection, direction and marker. */
export interface Sighting {
  kind: "seen";
  t: number;
  flow: string;
  conn: number;
  dir: Dir;
  marker: string;
}

export type Event = Chunk | Opened | Closed | Mark | Sighting;

export interface RecorderOptions {
  /** The clock, in milliseconds. Defaults to time since the recorder was made. */
  now?: () => number;
  /**
   * Patterns to look for in the bytes, matched against them read as Latin-1
   * (one character per byte). A match is found across chunk boundaries as long
   * as it is no longer than `MARKER_SPAN` bytes.
   */
  markers?: Record<string, RegExp>;
}

/** The longest match a marker can have across a chunk boundary. */
export const MARKER_SPAN = 256;

/** Looks for the markers in one direction of one connection. */
class Watch {
  private tail = "";
  private readonly found = new Set<string>();

  constructor(private readonly markers: Record<string, RegExp>) {}

  /** The markers this chunk completes for the first time. */
  read(chunk: Buffer): string[] {
    const names = Object.keys(this.markers).filter((n) => !this.found.has(n));
    if (names.length === 0) return [];
    const text = this.tail + chunk.toString("latin1");
    this.tail = text.slice(-MARKER_SPAN);
    const fresh = names.filter((n) => this.markers[n]!.test(text));
    for (const n of fresh) this.found.add(n);
    return fresh;
  }
}

export class Recorder {
  private readonly log: Event[] = [];
  private readonly servers: net.Server[] = [];
  private readonly sockets = new Set<net.Socket>();
  private readonly now: () => number;
  private readonly markers: Record<string, RegExp>;
  private conns = 0;
  private lastChunk = Number.NEGATIVE_INFINITY;
  private closing = false;

  constructor(options: RecorderOptions = {}) {
    const started = performance.now();
    this.now = options.now ?? (() => performance.now() - started);
    // A global or sticky pattern keeps its place between tests: strip the flags.
    this.markers = Object.fromEntries(
      Object.entries(options.markers ?? {}).map(([name, re]) => [
        name,
        new RegExp(re.source, re.ignoreCase ? "i" : ""),
      ]),
    );
  }

  /**
   * Listens on a free loopback port and relays every connection to `target`,
   * recording it under `flow`. Resolves with the port to point the client at.
   */
  relay(flow: string, target: { host: string; port: number }): Promise<number> {
    const server = net.createServer({ noDelay: true }, (client) => this.carry(flow, client, target));
    this.servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
    });
  }

  /** Leaves a step boundary in the record. */
  mark(label: string): void {
    this.log.push({ kind: "mark", t: this.now(), label });
  }

  /** Everything recorded so far, in the order it happened. */
  events(): readonly Event[] {
    return this.log;
  }

  /**
   * Resolves once no bytes have passed for `quietMs`, so a step's traffic has
   * landed before the next mark; gives up waiting after `limitMs`.
   */
  async settled(quietMs: number, limitMs = 30_000): Promise<void> {
    const deadline = this.now() + limitMs;
    for (;;) {
      const now = this.now();
      const since = now - this.lastChunk;
      if (since >= quietMs || now >= deadline) return;
      await new Promise((r) => setTimeout(r, Math.min(quietMs - since, deadline - now)));
    }
  }

  /** Ends every relay and the connections through them. */
  async close(): Promise<void> {
    // A connection the kernel accepted but Node has not handed over yet would
    // outlive the loop below and keep its server from closing: `carry` ends it.
    this.closing = true;
    const closed = this.servers.map((s) => new Promise<void>((r) => s.close(() => r())));
    for (const sock of this.sockets) sock.destroy();
    await Promise.all(closed);
    this.servers.length = 0;
  }

  private carry(flow: string, client: net.Socket, target: { host: string; port: number }): void {
    if (this.closing) {
      client.destroy();
      return;
    }
    const conn = ++this.conns;
    const server = net.connect({ host: target.host, port: target.port, noDelay: true });
    this.sockets.add(client).add(server);
    this.log.push({ kind: "open", t: this.now(), flow, conn });

    const pipe = (from: net.Socket, to: net.Socket, dir: Dir) => {
      const watch = new Watch(this.markers);
      from.on("data", (chunk: Buffer) => {
        const t = this.now();
        this.lastChunk = t;
        this.log.push({ kind: "chunk", t, flow, conn, dir, bytes: chunk.length });
        for (const marker of watch.read(chunk)) this.log.push({ kind: "seen", t, flow, conn, dir, marker });
        // The client may write before the target has answered the dial: Node
        // holds those bytes and sends them once connected.
        to.write(chunk);
      });
      // One side done sending: tell the other, and let what is in flight land.
      from.on("end", () => to.end());
    };
    pipe(client, server, "up");
    pipe(server, client, "down");

    let closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      client.destroy();
      server.destroy();
      this.sockets.delete(client);
      this.sockets.delete(server);
      this.log.push({ kind: "close", t: this.now(), flow, conn });
    };
    // A refused dial, a reset: either way the pair is over. The close event
    // that follows an error carries the record.
    client.on("error", () => {});
    server.on("error", () => {});
    client.on("close", done);
    server.on("close", done);
  }
}
