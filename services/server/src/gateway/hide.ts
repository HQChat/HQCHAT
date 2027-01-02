import * as crypto from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import {
  core,
  type GatewayKeyPair,
  type HideAsk,
  type HideEdge,
  type HideFiles,
  type HideGatewayEnd,
  type HidePresenceSplit,
  type HideRequest,
  type HqnSecret,
} from "@hqchat/common/core";
import { requestId, unknownPath } from "../server/http";
import { Admission, bump } from "./admission";
import { DEFAULT_LIMITS, type GatewayLimits, type RefusalReason } from "./gateway";
import { connectClientId } from "./mqtt-connect";
import { clientAddress } from "./ws-listener";

/**
 * noise-gw's second carrier, hqh/1 (docs/architecture/hide-transport.md): one
 * MQTT stream to EMQX crosses the bodies of ordinary POST requests, each body
 * exactly the size the client's sending rule chose and every answer exactly
 * the size the request asked for.
 *
 * Nothing of the carrier is decided here. The core reads and writes every
 * body (`HideGatewayEnd`); this file keeps what a process keeps: the table of
 * sessions, the broker's socket for each, the answers being held, the clocks.
 *
 *   - Everything this listener cannot authenticate gets the answer the API
 *     gives an unknown path (`unknownPath`), with nothing added: another
 *     method or path, a body too large, an opening that does not open, a
 *     session request in which nothing opens. A prober learns nothing from
 *     which check it failed, and a request in which nothing opens leaves its
 *     session untouched.
 *   - An opening costs what an hqn/1 handshake costs and is admitted by the
 *     same counts, on the client address the web server reports.
 *   - A client that breaks the protocol inside a session it authenticated
 *     ends that session; so does a broker that closes its stream.
 *   - The broker is the one that knows an account. Until it has accepted a
 *     session's CONNECT the session is given a few seconds and no file, and
 *     one it never accepts is forgotten.
 *   - The broker tells a client's friends at once when its presence changes,
 *     and a friend's network then shows a frame a moment after the client's
 *     request. So a session's presence, and the broker's word that it left,
 *     are kept back for a time drawn anew each time, up to `presenceDelayMs`.
 *     The client's presence asks for an acknowledgement: the gateway gives it
 *     and the broker gets the word without that request.
 *
 * This listener is bound to a private address: only the web server reaches
 * it. That is why the client address it reports (`X-Real-IP`) is believed.
 * The web server sends it the path's POSTs and nothing else: any other method
 * goes to the API, whose answer to a browser is a page this file does not have.
 */

export interface HideOptions {
  /** The one path that is served. */
  path: string;
  /** Loaded server key pairs, by key id: the ones hqn/1 uses. */
  keys: Map<number, GatewayKeyPair>;
  /** HQC-256 decapsulation, off the event loop. Rejects when overloaded. */
  decapsulate: (keyId: number, ct: Buffer) => Promise<HqnSecret>;
  /** Where the stream goes: EMQX's internal plain-TCP listener. */
  upstream: { host: string; port: number };
  limits?: Partial<HideLimits>;
  /** Clock, for the rate windows. */
  now?: () => number;
  /** Observability hook; never passed secrets. */
  onEvent?: (e: HideEvent) => void;
  /** A whole number from 0 up to `below`, not included: how a delay is drawn. Tests fix it. */
  draw?: (below: number) => number;
  /**
   * The media domain's origin, such as `https://media.example`: the one
   * place this gateway makes a file's PUT and GET for its clients. Without
   * it the carrier carries no file.
   */
  mediaBase?: string;
}

/** hqn/1's admission limits, and the session's bounds the transport description names. */
export interface HideLimits extends GatewayLimits {
  /** Largest request body, and largest answer a request may ask for. */
  bodyBytes: number;
  /** The stream window: how far either side sends past the last acknowledgement. */
  windowBytes: number;
  /** A session is forgotten this long after its last request ended. */
  idleMs: number;
  /** A session with no request this long after its opening is forgotten. */
  firstRequestMs: number;
  /** Longest an answer waits for stream bytes, whatever the request asks. */
  maxHoldSeconds: number;
  /** Sessions from one address. */
  sessionsPerIp: number;
  /** Sessions from one IPv4 /24 or IPv6 /56: addresses are plentiful inside one. */
  sessionsPerPrefix: number;
  /**
   * A session whose CONNECT the broker has not accepted this long after its
   * opening is forgotten. The CONNECT goes to the broker with the opening, so
   * the wait is the broker's own check with the auth service, which the
   * broker gives 5 s: twice that.
   */
  acceptMs: number;
  /** Sessions across the whole process. */
  maxSessions: number;
  /** Bytes the broker has not read yet, past which the session ends. */
  upstreamBufferBytes: number;
  /** How long the opening's answer waits for the broker's CONNACK to ride in it. */
  connackWaitMs: number;
  /** The length of a second of `hold`; tests shorten it. */
  secondMs: number;
  /** The longest a session's presence, and the close of its broker stream, are kept back. 0 keeps nothing back. */
  presenceDelayMs: number;
  /** Bytes of files' pieces held in memory across all sessions, past which a new piece is refused. */
  filesBytes: number;
  /** The same for the sessions of one address. */
  filesBytesPerIp: number;
  /** The same for one session. */
  filesBytesPerSession: number;
  /** A session's fetched pieces are let go when none of their bytes left for this long. */
  pieceIdleMs: number;
  /** How long the media domain has to answer, and how long an upload may stand still. */
  fileTimeoutMs: number;
  /** Bytes of one upload the upload host has not taken yet, past which the upload is given up. */
  uploadBufferBytes: number;
}

export const DEFAULT_HIDE_LIMITS: HideLimits = {
  ...DEFAULT_LIMITS,
  bodyBytes: 256 * 1024,
  windowBytes: 256 * 1024,
  idleMs: 300_000,
  firstRequestMs: 30_000,
  maxHoldSeconds: 60,
  sessionsPerIp: 8,
  sessionsPerPrefix: 64,
  acceptMs: 10_000,
  maxSessions: 20_000,
  upstreamBufferBytes: 1024 * 1024,
  connackWaitMs: 1000,
  secondMs: 1000,
  presenceDelayMs: 10_000,
  filesBytes: 64 * 1024 * 1024,
  filesBytesPerIp: 8 * 1024 * 1024,
  filesBytesPerSession: 4 * 1024 * 1024,
  pieceIdleMs: 60_000,
  fileTimeoutMs: 60_000,
  uploadBufferBytes: 8 * 1024 * 1024,
};

/** What an answer's own bytes take of its body, at most: a file's slices fill the rest. */
const ANSWER_OVERHEAD = 128;
/** The most the addon is told is free: it counts in 32 bits. */
const U32 = 0xffff_ffff;
/** An acknowledgement the gateway gives for a client's presence: a PUBACK. */
const ACK_BYTES = 4;
/** How many of them a session may leave waiting for an answer with room. An app has one or two. */
const ACKS_MOST = 64;
const NOTHING = Buffer.alloc(0);

/**
 * The length of the whole file, as the answer to a request for `length`
 * bytes of it from `from` says it; 0 for an answer that is not that piece.
 * A media domain that ignores the range answers with the whole file, which
 * is the piece only when it was asked from the start.
 */
function wholeLength(res: Response, from: number, length: number): number {
  if (res.status !== 206) return res.status === 200 && from === 0 ? length : 0;
  const said = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
  if (!said) return 0;
  const [first, last, total] = [Number(said[1]), Number(said[2]), Number(said[3])];
  return first === from && last - first + 1 === length && total <= U32 ? total : 0;
}

/** A response's body when it is `max` bytes at most; null for a longer one, which is left unread. */
async function atMost(res: Response, max: number): Promise<Buffer | null> {
  if (!res.body) return NOTHING;
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    length += value.length;
    if (length > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/** `close` reasons the gateway gives. */
export const CLOSE_BROKER = 1;

export type HideRefusal =
  | RefusalReason
  /** Not a POST to the path. */
  | "route"
  /** A body larger than `bodyBytes`. */
  | "body"
  /** A body that is neither a live session's request nor an opening. */
  | "opening"
  /** Too many sessions in the process. */
  | "sessions"
  /** A session request in which nothing opens, or a seventeenth in flight. */
  | "request"
  /** A client that broke the protocol inside its session. */
  | "protocol";

export type HideEvent =
  | { t: "refused"; reason: HideRefusal; ip: string }
  | { t: "established"; ip: string; clientId: string | null; handshakeMs: number }
  | { t: "closed"; ip: string; clientId: string | null; why: SessionEnd; bytesUp: number; bytesDown: number };

/** Why a session ended. */
export type SessionEnd = "idle" | "client" | "broker" | "unaccepted" | "stalled" | "protocol" | "shutdown";

export interface HideStats {
  sessions: number;
  halfOpen: number;
  held: number;
  /** Broker streams of ended sessions, not closed yet. */
  leaving: number;
  /** Bytes of files held in memory, or kept free for a download under way. */
  filesBytes: number;
  refused: Partial<Record<HideRefusal, number>>;
}

/** An answer waiting for stream bytes. */
interface Held {
  request: HideRequest;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  timer: NodeJS.Timeout;
}

interface Session {
  key: string;
  end: HideGatewayEnd;
  ip: string;
  clientId: string | null;
  up: net.Socket;
  /** Sorts the client's stream into what the broker gets now and its presence. */
  split: HidePresenceSplit;
  /** The presence publish being kept back, and when it goes. No clock runs once it is due. */
  presence: { at: number; timer: NodeJS.Timeout | null; packet: Buffer } | null;
  /** Acknowledgements of the client's presence, waiting for an answer with room. */
  acks: Buffer;
  /** The broker accepted the CONNECT: the session is an account's. */
  accepted: boolean;
  /** Runs until the broker accepts: what is left of the time it has. */
  unaccepted: NodeJS.Timeout | null;
  /** The opening's answer has left. */
  opened: boolean;
  /** Runs while fetched pieces wait and none of their bytes leaves. */
  pieces: NodeJS.Timeout | null;
  /** The files this gateway sends and fetches for the client. */
  files: HideFiles;
  /** Whether the broker's stream stands between two packets, where a file's may go. */
  edge: HideEdge;
  /** Stops the file requests under way when the session ends. */
  fetches: AbortController;
  /** Uploads under way: the request each one's bytes go on to. */
  puts: Map<bigint, http.ClientRequest>;
  held: Held[];
  /** Runs while no request is in hand: the session's idle clock. */
  idle: NodeJS.Timeout | null;
  /** The broker closed its stream: the answer in hand says so and is the last. */
  brokerGone: boolean;
  bytesUp: number;
  bytesDown: number;
}

class HideGateway {
  private readonly limits: HideLimits;
  private readonly now: () => number;
  private readonly admission: Admission;
  private readonly sessions = new Map<string, Session>();
  /** Broker streams of ended sessions, each with the clock that closes it. */
  private readonly leaving = new Map<net.Socket, NodeJS.Timeout>();
  private readonly draw: (below: number) => number;
  private readonly refused: Partial<Record<HideRefusal, number>> = {};
  /** Bytes of files held across all sessions, and by the sessions of each address. */
  private filesHeld = 0;
  private readonly filesByIp = new Map<string, number>();

  constructor(private readonly opts: HideOptions) {
    this.limits = { ...DEFAULT_HIDE_LIMITS, ...(opts.limits ?? {}) };
    this.now = opts.now ?? Date.now;
    this.draw = opts.draw ?? ((below) => crypto.randomInt(below));
    // A session is to this carrier what an established stream is to hqn/1.
    this.admission = new Admission(
      {
        ...this.limits,
        perIpConnections: this.limits.sessionsPerIp,
        perPrefixConnections: this.limits.sessionsPerPrefix,
      },
      this.now,
    );
  }

  stats(): HideStats {
    let held = 0;
    for (const s of this.sessions.values()) held += s.held.length;
    return {
      sessions: this.sessions.size,
      halfOpen: this.admission.stats().halfOpen,
      held,
      leaving: this.leaving.size,
      filesBytes: this.filesHeld,
      refused: { ...this.refused },
    };
  }

  /** Ends every session: the process is stopping. */
  close(): void {
    for (const s of [...this.sessions.values()]) this.end(s, "shutdown");
    for (const [up, timer] of [...this.leaving]) {
      clearTimeout(timer);
      up.destroy();
    }
    this.leaving.clear();
  }

  /** A delay for presence: anything up to the bound, the bound included. */
  private delay(): number {
    const most = this.limits.presenceDelayMs;
    return most > 0 ? this.draw(most + 1) : 0;
  }

  /**
   * Sends the client's stream bytes to the broker, its presence later. The
   * packets that carry a file never reach the broker: they are this
   * gateway's, and taken from a session the broker accepted only. False for
   * a client that broke the carrier's rules: its session ends.
   */
  private upward(session: Session, bytes: Buffer): boolean {
    const sorted = session.split.push(bytes);
    if (sorted.now.length) session.up.write(sorted.now);
    if (sorted.presence) this.keep(session, sorted.presence);
    this.say(session);
    if (sorted.acks.length) session.acks = Buffer.concat([session.acks, sorted.acks]);
    if (session.acks.length > ACKS_MOST * ACK_BYTES) return false;
    if (sorted.aside.length && !session.accepted) return false;
    for (const packet of sorted.aside) {
      const ask = this.filed(session, (files) => files.take(packet, Math.min(U32, this.filesFree(session))));
      if (ask) this.fileStep(session, ask);
    }
    return true;
  }

  /** What `session` may still hold of files: the least of its own room, its address's and the process's. */
  private filesFree(session: Session): number {
    const l = this.limits;
    return Math.max(
      0,
      Math.min(
        l.filesBytes - this.filesHeld,
        l.filesBytesPerIp - (this.filesByIp.get(session.ip) ?? 0),
        l.filesBytesPerSession - session.files.held,
      ),
    );
  }

  /** Runs `step` on a session's files and keeps the counts of what is held. */
  private filed<T>(session: Session, step: (files: HideFiles) => T): T {
    const before = session.files.held;
    const result = step(session.files);
    this.count(session, session.files.held - before);
    return result;
  }

  private count(session: Session, bytes: number): void {
    this.filesHeld += bytes;
    bump(this.filesByIp, session.ip, bytes);
  }

  /**
   * Keeps the clock on the pieces a session fetched and has not taken. It
   * starts when a piece comes, starts again whenever bytes of one leave
   * (`took`), and lets the pieces go when it runs out: the client is told
   * those downloads failed.
   */
  private watch(session: Session, took: boolean): void {
    const waiting = this.sessions.has(session.key) && session.files.fetched > 0;
    if (waiting && session.pieces && !took) return;
    if (session.pieces) clearTimeout(session.pieces);
    session.pieces = waiting
      ? setTimeout(() => {
          session.pieces = null;
          this.filed(session, (files) => files.letGo());
        }, this.limits.pieceIdleMs)
      : null;
  }

  /** Whether a URL is the media domain's: held to it here as well as where the packet was read. */
  private atMedia(url: string): boolean {
    try {
      return new URL(url).origin === this.opts.mediaBase;
    } catch {
      return false;
    }
  }

  /**
   * Takes the step a client's file needs. An upload's bytes go on to the
   * upload host as they come out of the stream, and a download is read a
   * piece at a time: no file is whole here.
   */
  private fileStep(session: Session, ask: HideAsk): void {
    if (ask.kind === "get") {
      void this.getPiece(session, ask);
    } else if (ask.kind === "putOpen") {
      this.putOpen(session, ask);
    } else if (ask.kind === "putStop") {
      session.puts.get(ask.job)?.destroy();
      session.puts.delete(ask.job);
    } else {
      const req = session.puts.get(ask.job);
      if (!req) return;
      req.write(ask.bytes);
      // The upload host reads faster than a phone writes. One that does
      // not is given up on before the bytes it leaves pile up here.
      if (req.writableLength > this.limits.uploadBufferBytes) req.destroy(new Error("upload host too slow"));
      else if (ask.last) req.end();
    }
  }

  /**
   * Opens the PUT an upload's bytes go on to, with exactly the headers the
   * client gave and the length it said. The upload host's answer is told
   * to the session whenever it comes, status 0 when none does: an upload
   * that stands still for the timeout, a host that cannot be reached, a
   * redirect (never followed).
   */
  private putOpen(session: Session, ask: Extract<HideAsk, { kind: "putOpen" }>): void {
    const said = (req: http.ClientRequest | null, status: number) => {
      if (req && session.puts.get(ask.job) !== req) return;
      session.puts.delete(ask.job);
      req?.destroy();
      if (this.sessions.has(session.key)) this.filed(session, (files) => files.putDone(ask.job, status));
    };
    if (!this.atMedia(ask.url)) {
      said(null, 0);
      return;
    }
    const headers = { ...Object.fromEntries(ask.headers), "content-length": String(ask.length) };
    const req = (ask.url.startsWith("https:") ? https : http).request(ask.url, {
      method: "PUT",
      headers,
      signal: session.fetches.signal,
    });
    session.puts.set(ask.job, req);
    req.setTimeout(this.limits.fileTimeoutMs, () => said(req, 0));
    req.on("error", () => said(req, 0));
    req.on("response", (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      said(req, status >= 300 && status < 400 ? 0 : status);
    });
    if (ask.length === 0) req.end();
  }

  /**
   * Reads one piece of a file from the media domain and tells the session
   * what came: status 0 for no answer, an answer that is not the piece
   * asked for, or a redirect, which is never followed.
   */
  private async getPiece(session: Session, ask: Extract<HideAsk, { kind: "get" }>): Promise<void> {
    let [status, total] = [0, 0];
    let body: Buffer = NOTHING;
    try {
      if (!this.atMedia(ask.url)) throw new Error("not the media domain");
      const res = await fetch(ask.url, {
        // A request for a range is made without compression: the bytes are the file's own.
        headers: { range: `bytes=${ask.from}-${ask.from + ask.most - 1}` },
        signal: AbortSignal.any([session.fetches.signal, AbortSignal.timeout(this.limits.fileTimeoutMs)]),
        redirect: "error",
      });
      const read = res.ok ? await atMost(res, ask.most) : NOTHING;
      if (!res.ok) await res.body?.cancel().catch(() => {});
      if (read) {
        [status, body] = [res.status, read];
        total = res.ok ? wholeLength(res, ask.from, read.length) : 0;
      }
    } catch {
      status = 0;
      body = NOTHING;
    }
    if (!this.sessions.has(session.key)) return;
    this.filed(session, (files) => files.got(ask.job, status, total, body));
    this.watch(session, false);
  }

  /**
   * Keeps a presence publish back. It takes the place of one still kept:
   * presence is retained state, so the last word is the one friends need.
   * It never goes before the one it replaces would have.
   */
  private keep(session: Session, packet: Buffer): void {
    const now = this.now();
    const at = Math.max(session.presence?.at ?? 0, now + this.delay());
    if (session.presence?.timer) clearTimeout(session.presence.timer);
    const kept: Session["presence"] = { at, timer: null, packet };
    session.presence = kept;
    if (at <= now) return;
    kept.timer = setTimeout(() => {
      kept.timer = null;
      this.say(session);
    }, at - now);
  }

  /**
   * Writes the presence that is due into the broker's stream. Other packets
   * pass as their bytes come, so the stream may be inside one: the presence
   * then waits for that packet's last byte.
   */
  private say(session: Session): void {
    const kept = session.presence;
    if (!kept || kept.timer || !session.split.between) return;
    session.presence = null;
    session.up.write(kept.packet);
  }

  /**
   * Closes a session's broker stream. The broker says the client left the
   * moment the stream closes. After an end that follows something the client
   * did or stopped doing, the stream therefore closes a drawn time later;
   * what the broker sends meanwhile is for nobody.
   */
  private leave(session: Session, why: SessionEnd): void {
    // A session the broker never accepted was never said to be there.
    const told = session.accepted && (why === "client" || why === "idle" || why === "protocol");
    const wait = told ? this.delay() : 0;
    if (wait === 0) {
      session.up.destroy();
      return;
    }
    const up = session.up;
    up.removeAllListeners("data");
    up.resume();
    this.leaving.set(
      up,
      setTimeout(() => up.destroy(), wait),
    );
    up.once("close", () => {
      clearTimeout(this.leaving.get(up));
      this.leaving.delete(up);
    });
  }

  private refuse(req: http.IncomingMessage, res: http.ServerResponse, reason: HideRefusal): void {
    this.refused[reason] = (this.refused[reason] ?? 0) + 1;
    this.opts.onEvent?.({ t: "refused", reason, ip: clientAddress(req) });
    if (!res.headersSent && !res.destroyed) unknownPath(req, res);
  }

  private answer(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    if (res.destroyed) return;
    // Echoed on every response of this host, as the API does.
    res.setHeader("x-request-id", requestId(req));
    res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  }

  /** Every request: reads the body, a bounded one, then routes it. */
  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== "POST" || req.url !== this.opts.path) {
      this.refuse(req, res, "route");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on("data", (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > this.limits.bodyBytes) {
        refused = true;
        // The rest is discarded, so the answer still reaches the client.
        this.refuse(req, res, "body");
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => {
      /* a reset client is not an event worth logging */
    });
    req.on("end", () => {
      if (!refused) this.route(req, res, Buffer.concat(chunks));
    });
  }

  private route(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    const id = core.hideSessionIdOf(body);
    const session = id ? this.sessions.get(id.toString("hex")) : undefined;
    if (session) this.request(session, req, res, body);
    else void this.opening(req, res, body);
  }

  // ── A session's requests ──────────────────────────────────────────────────

  /** A call into the core for `session`. One that throws is a client that broke the protocol: the session ends. */
  private guarded<T>(
    session: Session,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    call: () => T,
  ): T | undefined {
    try {
      return call();
    } catch {
      this.end(session, "protocol");
      this.refuse(req, res, "protocol");
      return undefined;
    }
  }

  private request(session: Session, req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    const request = this.guarded(session, req, res, () => session.end.request(body));
    if (request === undefined) return;
    if (!request) {
      this.refuse(req, res, "request");
      return;
    }
    if (session.idle) clearTimeout(session.idle);
    session.idle = null;

    const up = session.end.take();
    if (up.length) {
      session.bytesUp += up.length;
      if (!this.upward(session, up)) {
        this.end(session, "protocol");
        this.refuse(req, res, "protocol");
        return;
      }
      // Bodies cannot be made to wait as a socket can: a broker that stopped
      // reading ends the session, before what it has not read fills memory.
      if (session.up.writableLength > this.limits.upstreamBufferBytes) {
        this.end(session, "stalled");
        this.refuse(req, res, "request");
        return;
      }
    }
    // The request's acknowledgement may have made room for the broker's stream.
    if (session.end.backlog < this.limits.windowBytes) session.up.resume();

    const holdMs = Math.min(request.hold, this.limits.maxHoldSeconds) * this.limits.secondMs;
    const now = holdMs === 0 || session.end.unsent > 0 || session.brokerGone || session.end.closed !== null;
    if (now) {
      this.respond(session, request, req, res);
      return;
    }

    const held: Held = { request, req, res, timer: setTimeout(() => this.release(session, held), holdMs) };
    session.held.push(held);
    // A client that went away is owed nothing.
    res.once("close", () => {
      if (res.writableEnded || !session.held.includes(held)) return;
      clearTimeout(held.timer);
      session.held = session.held.filter((h) => h !== held);
      session.end.dropped(held.request.name);
      this.rest(session);
    });
  }

  /** Answers a held request now. */
  private release(session: Session, held: Held): void {
    clearTimeout(held.timer);
    session.held = session.held.filter((h) => h !== held);
    this.respond(session, held.request, held.req, held.res);
  }

  /** Writes the answer to `request`; ends the session if it was its last. */
  private respond(session: Session, request: HideRequest, req: http.IncomingMessage, res: http.ServerResponse): void {
    // The broker's bytes go first. What the gateway writes itself fills the
    // room the answer has left, between two of the broker's packets: the
    // acknowledgements of the client's presence, whole ones only, then a
    // file's slices.
    let room = session.edge.whole ? request.want - session.end.unsent - ANSWER_OVERHEAD : 0;
    const acks = Math.min(session.acks.length, Math.max(0, room - (room % ACK_BYTES)));
    if (acks > 0) {
      session.end.send(session.acks.subarray(0, acks));
      session.acks = session.acks.subarray(acks);
      room -= acks;
    }
    if (room > 0 && session.files.pending) {
      const before = session.files.fetched;
      const slices = this.filed(session, (files) => files.fill(room));
      if (slices.length) session.end.send(slices);
      this.watch(session, session.files.fetched < before);
    }
    const body = this.guarded(session, req, res, () => session.end.answer(request));
    if (body === undefined) return;
    this.answer(req, res, body);
    if (session.end.closed !== null) this.end(session, "client");
    else if (session.brokerGone) this.end(session, "broker");
    else this.rest(session);
  }

  /** Starts the idle clock once no request is in hand. */
  private rest(session: Session, ms = this.limits.idleMs): void {
    if (session.held.length || !this.sessions.has(session.key)) return;
    if (session.idle) clearTimeout(session.idle);
    session.idle = setTimeout(() => this.end(session, "idle"), ms);
  }

  private end(session: Session, why: SessionEnd): void {
    if (!this.sessions.delete(session.key)) return;
    if (session.idle) clearTimeout(session.idle);
    if (session.unaccepted) clearTimeout(session.unaccepted);
    // Presence still kept back is not said: the close says the client left.
    if (session.presence?.timer) clearTimeout(session.presence.timer);
    session.presence = null;
    // Its files go with it: the requests under way stop, what was held is let go.
    session.fetches.abort();
    session.puts.clear();
    this.count(session, -session.files.held);
    this.watch(session, false);
    this.leave(session, why);
    // The session is gone: what it held is answered as any request for it now is.
    for (const held of session.held) {
      clearTimeout(held.timer);
      this.refuse(held.req, held.res, "request");
    }
    session.held = [];
    this.admission.connectionClosed(session.ip);
    this.opts.onEvent?.({
      t: "closed",
      ip: session.ip,
      clientId: session.clientId,
      why,
      bytesUp: session.bytesUp,
      bytesDown: session.bytesDown,
    });
  }

  // ── The opening ───────────────────────────────────────────────────────────

  private async opening(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): Promise<void> {
    let msg1: Buffer;
    let keyId: number;
    try {
      ({ keyId, msg1 } = core.hideReadOpeningRequest(body));
    } catch {
      return this.refuse(req, res, "opening");
    }
    const key = this.opts.keys.get(keyId);
    if (!key) return this.refuse(req, res, "header");
    if (this.sessions.size >= this.limits.maxSessions) return this.refuse(req, res, "sessions");
    const ip = clientAddress(req);
    const refusal = this.admission.refusalFor(ip);
    if (refusal) return this.refuse(req, res, refusal);

    const started = this.now();
    const leave = this.admission.startHandshake(ip);
    try {
      if (!this.admission.freshEphemeral(core.HqnGatewayHandshake.ephemeralOf(msg1))) {
        return this.refuse(req, res, "replay");
      }
      let accepting: InstanceType<typeof core.HideAccepting>;
      try {
        accepting = new core.HideAccepting(key, msg1);
      } catch {
        return this.refuse(req, res, "noise");
      }
      let secret: HqnSecret;
      try {
        secret = await this.opts.decapsulate(keyId, accepting.ciphertext());
      } catch {
        return this.refuse(req, res, "overloaded");
      }
      let want: number;
      let connect: Buffer;
      let end: HideGatewayEnd;
      try {
        const accepted = accepting.finish(secret, { window: this.limits.windowBytes, maxWant: this.limits.bodyBytes });
        want = accepted.want;
        connect = accepted.takeConnect();
        end = accepted.takeEnd();
      } catch {
        // The core refuses with a thrown error; every refusal is the same answer.
        return this.refuse(req, res, "noise");
      }
      const up = await this.connect();
      if (!up) return this.refuse(req, res, "upstream");
      // The client left while its opening was being worked on.
      if (res.destroyed) return void up.destroy();
      const session = this.establish(end, ip, connect, up);
      this.opts.onEvent?.({ t: "established", ip, clientId: session.clientId, handshakeMs: this.now() - started });
      await this.firstBytes(session);
      this.answer(req, res, end.openingAnswer(want));
      session.opened = true;
      if (session.brokerGone) return this.end(session, "broker");
      this.rest(session, this.limits.firstRequestMs);
    } finally {
      leave();
    }
  }

  /** A connection to the broker, or null. */
  private connect(): Promise<net.Socket | null> {
    return new Promise((resolve) => {
      const up = net.connect({ host: this.opts.upstream.host, port: this.opts.upstream.port, noDelay: true });
      up.once("connect", () => resolve(up));
      up.once("error", () => resolve(null));
    });
  }

  /**
   * Enters the session in the table and joins it to its broker stream. The
   * session is not an account's yet: it has `acceptMs` for the broker to
   * accept its CONNECT.
   */
  private establish(end: HideGatewayEnd, ip: string, connect: Buffer, up: net.Socket): Session {
    const session: Session = {
      key: end.id.toString("hex"),
      end,
      ip,
      clientId: connectClientId(connect),
      up,
      split: new core.HidePresenceSplit(),
      presence: null,
      acks: NOTHING,
      accepted: false,
      unaccepted: setTimeout(() => this.end(session, "unaccepted"), this.limits.acceptMs),
      opened: false,
      pieces: null,
      files: new core.HideFiles(this.opts.mediaBase ?? ""),
      edge: new core.HideEdge(),
      fetches: new AbortController(),
      puts: new Map(),
      held: [],
      idle: null,
      brokerGone: false,
      bytesUp: connect.length,
      bytesDown: 0,
    };
    this.sessions.set(session.key, session);
    this.admission.connectionOpened(ip);
    up.write(connect);
    up.on("error", () => {
      /* the close that follows is what ends the stream */
    });
    up.on("data", (chunk: Buffer) => {
      session.bytesDown += chunk.length;
      session.edge.push(chunk);
      if (session.unaccepted && session.edge.accepted) {
        clearTimeout(session.unaccepted);
        session.unaccepted = null;
        session.accepted = true;
      }
      end.send(chunk);
      // The client has a window's worth it has not acknowledged: the broker waits.
      if (end.backlog >= this.limits.windowBytes) up.pause();
      while (session.held.length && end.unsent > 0) this.release(session, session.held[0]!);
    });
    up.once("close", () => {
      if (!this.sessions.has(session.key)) return;
      session.brokerGone = true;
      end.close(CLOSE_BROKER);
      // Whoever is waiting learns it now, and the session ends with that
      // answer. With nobody waiting it ends here: the next request is one
      // for a session that is not there. The opening's answer, while it is
      // still owed, is the one that says it.
      const first = session.held[0];
      if (first) this.release(session, first);
      else if (session.opened) this.end(session, "broker");
    });
    return session;
  }

  /** Waits, a bounded time, for the broker's first bytes or its close, so the CONNACK rides the opening's answer. */
  private firstBytes(session: Session): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        session.up.off("data", done);
        session.up.off("close", done);
        resolve();
      };
      const timer = setTimeout(done, this.limits.connackWaitMs);
      session.up.once("data", done);
      session.up.once("close", done);
    });
  }
}

export interface CreatedHideListener {
  /** The listener, for a private address: the web server is its one client. */
  server: http.Server;
  stats: () => HideStats;
  /** Ends every session. */
  close: () => void;
}

export function createHideListener(opts: HideOptions): CreatedHideListener {
  const gateway = new HideGateway(opts);
  return {
    server: http.createServer((req, res) => gateway.handle(req, res)),
    stats: () => gateway.stats(),
    close: () => gateway.close(),
  };
}
