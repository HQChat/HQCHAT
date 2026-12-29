// noise-gw's hide carrier (gateway/hide.ts): one MQTT stream across the bodies
// of POST requests. Driven over real loopback HTTP against a fake broker, with
// the core's client end on the other side and real HQC.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import { after, test } from "node:test";
import { core, type HideClientEnd, type HqnSecret } from "@hqchat/common/core";
import { CLOSE_BROKER, createHideListener, type HideEvent, type HideLimits } from "../../src/gateway/hide";
import { createApiHandler } from "../../src/server/api";
import { createServerHandler } from "../../src/server/main";
import {
  HideSession,
  HQH_PROLOGUE_LABEL,
  HQH_VERSION,
  openingPayload,
  openingRequest,
  readOpeningAnswer,
  sessionRequest,
} from "../reference/protocol/hide";
import { HqnInitiator, type Kem } from "../reference/protocol/noise";

const PATH = "/sync";
const KEY = new core.GatewayKeyPair({ keyId: 3, x25519: crypto.randomBytes(32), hqcSeed: crypto.randomBytes(32) });
const WINDOW = 4096;
const CONNECT = Buffer.from("CONNECT, as the app writes it");
const CONNACK = Buffer.from([0x20, 0x02, 0x00, 0x00]);

const toClose: { close: () => unknown }[] = [];
after(() => {
  for (const s of toClose) s.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Connections a server has open, as of its last look; asks again each time. */
const counts = new WeakMap<http.Server, number>();
function connections(server: http.Server): number {
  server.getConnections((_e, n) => counts.set(server, n));
  return counts.get(server) ?? -1;
}

/** Waits, two seconds at most, for what the far end does a moment later. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await sleep(10);
  assert.ok(done(), what);
}

/** A fake broker: answers the first bytes of a connection with a CONNACK, and says what else the test tells it to. */
async function fakeBroker(o: BrokerOptions = {}) {
  const received: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    let first = true;
    s.on("data", (d: Buffer) => {
      received.push(d);
      if (first && o.refuse) s.destroy();
      else if (first && o.connack !== false) s.write(CONNACK);
      if (first && o.stall) s.pause();
      first = false;
    });
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  toClose.push({
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    sockets,
    text: () => Buffer.concat(received).toString(),
    write: (data: Buffer | string) => sockets.at(-1)!.write(data),
    hangUp: () => sockets.at(-1)!.destroy(),
    reset: () => sockets.at(-1)!.resetAndDestroy(),
  };
}

interface BrokerOptions {
  /** No CONNACK of its own. */
  connack?: boolean;
  /** Closes the stream when the CONNECT comes. */
  refuse?: boolean;
  /** Reads nothing after the CONNECT. */
  stall?: boolean;
}

interface Options {
  limits?: Partial<HideLimits>;
  broker?: BrokerOptions;
  decapsulate?: (ct: Buffer) => Promise<HqnSecret>;
  upstreamPort?: number;
}

async function gateway(o: Options = {}) {
  const broker = await fakeBroker(o.broker);
  const events: HideEvent[] = [];
  const gw = createHideListener({
    path: PATH,
    keys: new Map([[KEY.keyId, KEY]]),
    decapsulate: (_k, ct) => (o.decapsulate ? o.decapsulate(ct) : KEY.decapsulate(ct)),
    upstream: { host: "127.0.0.1", port: o.upstreamPort ?? broker.port },
    limits: { windowBytes: WINDOW, connackWaitMs: 200, ...(o.limits ?? {}) },
    onEvent: (e) => events.push(e),
  });
  await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
  toClose.push({
    close: () => {
      gw.close();
      gw.server.close();
      gw.server.closeAllConnections();
    },
  });
  const port = (gw.server.address() as net.AddressInfo).port;
  const ended = () => events.flatMap((e) => (e.t === "closed" ? [e.why] : []));
  const refusals = () => events.flatMap((e) => (e.t === "refused" ? [e.reason] : []));
  return { ...gw, broker, events, port, ended, refusals };
}

type Gateway = Awaited<ReturnType<typeof gateway>>;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface PostOptions {
  path?: string;
  method?: string;
  headers?: Record<string, string>;
  /** Receives the request, to abort it. */
  sent?: (req: http.ClientRequest) => void;
}

function post(port: number, body: Buffer, o: PostOptions = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: o.path ?? PATH,
        method: o.method ?? "POST",
        agent: false,
        headers: { "content-type": "application/octet-stream", ...(o.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    o.sent?.(req);
    req.end(body);
  });
}

/** Opens a session; the client's end, with the opening's answer read. */
async function open(
  gw: Gateway,
  o: { want?: number; window?: number } = {},
): Promise<{ client: HideClientEnd; answer: Answer }> {
  const opening = core.HideOpening.start(KEY.publicKey(), o.want ?? 600, CONNECT, 15_000, o.window ?? WINDOW);
  const answer = await post(gw.port, opening.takeBody());
  assert.equal(answer.status, 200);
  return { client: opening.finish(answer.body), answer };
}

/** One request and its answer, read by the client. */
async function exchange(gw: Gateway, client: HideClientEnd, o: { want?: number; hold?: number; size?: number } = {}) {
  const { name, body } = client.request(o.want ?? 400, o.hold ?? 0, o.size ?? 300);
  const answer = await post(gw.port, body);
  if (answer.status === 200) assert.equal(client.answered(name, answer.body), true);
  else client.failed(name);
  return answer;
}

test("a session opens with the CONNACK in its answer and carries the stream both ways", async () => {
  const gw = await gateway();
  const { client, answer } = await open(gw, { want: 600 });
  assert.equal(answer.body.length, 600);
  assert.equal(answer.headers["content-type"], "application/octet-stream");
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.match(String(answer.headers["x-request-id"]), /^[A-Za-z0-9_.:-]{1,64}$/);
  assert.ok(client.take().equals(CONNACK), "the CONNACK rode the opening's answer");
  assert.equal(gw.broker.text(), CONNECT.toString());
  assert.deepEqual(gw.stats(), { sessions: 1, halfOpen: 0, held: 0, refused: {} });
  const established = gw.events.find((e) => e.t === "established");
  assert.equal(established?.ip, "127.0.0.1");

  client.send(Buffer.from("|PUBLISH up"));
  const first = await exchange(gw, client, { want: 450, size: 700 });
  assert.equal(first.body.length, 450);
  await until(() => gw.broker.text().endsWith("|PUBLISH up"), "the broker gets the client's bytes");

  gw.broker.write("PUBLISH down");
  const second = await exchange(gw, client, { want: 380, hold: 5 });
  assert.equal(second.body.length, 380);
  assert.equal(client.take().toString(), "PUBLISH down");
  assert.deepEqual([client.backlog, client.unsent, client.inFlight], [0, 0, 0]);
});

/** What the API itself answers a POST to a path it does not serve. */
async function unknownPathAnswer(): Promise<Answer> {
  const server = http.createServer(
    createServerHandler({ auth: () => {}, api: createApiHandler(), brokerProblems: () => [] }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  toClose.push(server);
  return post((server.address() as net.AddressInfo).port, Buffer.from("anything"), { path: "/nothing-here" });
}

test("every refusal is the answer this host gives an unknown path, and nothing else", async () => {
  const reference = await unknownPathAnswer();
  assert.equal(reference.status, 404);
  assert.equal(reference.body.toString(), '{"error":"not found"}');
  const names = (a: Answer) => Object.keys(a.headers).sort();
  const same = (a: Answer, what: string) => {
    assert.equal(a.status, 404, what);
    assert.ok(a.body.equals(reference.body), what);
    assert.deepEqual(names(a), names(reference), what);
    for (const h of ["content-type", "cache-control", "content-length", "transfer-encoding", "connection"]) {
      assert.equal(a.headers[h], reference.headers[h], `${what}: ${h}`);
    }
  };

  const gw = await gateway({ limits: { bodyBytes: 16_000 } });
  same(await post(gw.port, Buffer.alloc(0), { method: "GET" }), "another method");
  same(await post(gw.port, crypto.randomBytes(300), { path: "/sync/" }), "another path");
  same(await post(gw.port, Buffer.alloc(0)), "an empty body");
  // Random bytes, with a first one that is no version of the carrier.
  const noise = (size: number) => Buffer.concat([Buffer.from([0xff]), crypto.randomBytes(size - 1)]);
  same(await post(gw.port, noise(300)), "bytes that are no opening");
  same(await post(gw.port, noise(15_000)), "random bytes the size of an opening");
  same(await post(gw.port, crypto.randomBytes(400_000)), "a body too large");

  const opening = core.HideOpening.start(KEY.publicKey(), 600, CONNECT, 15_000, WINDOW);
  const body = opening.takeBody();
  const otherKey = Buffer.from(body);
  otherKey[1] = 9;
  same(await post(gw.port, otherKey), "a key the gateway does not have");
  const bent = core.HideOpening.start(KEY.publicKey(), 600, CONNECT, 15_000, WINDOW).takeBody();
  bent[100]! ^= 1;
  same(await post(gw.port, bent), "an opening that does not open");
  const answer = await post(gw.port, body);
  assert.equal(answer.status, 200);
  same(await post(gw.port, body), "the same opening again");

  const client = opening.finish(answer.body);
  const { name, body: request } = client.request(400, 0, 300);
  const bentRequest = Buffer.from(request);
  bentRequest[40]! ^= 1;
  same(await post(gw.port, bentRequest), "a request in which nothing opens");
  const good = await post(gw.port, request);
  assert.equal(good.status, 200);
  assert.equal(client.answered(name, good.body), true, "the session was left untouched");
  same(await post(gw.port, request), "the same request again");

  assert.deepEqual(gw.stats().refused, { route: 2, opening: 3, body: 1, header: 1, noise: 1, replay: 1, request: 2 });
  assert.equal(gw.stats().sessions, 1);
});

test("a held answer leaves when the broker writes, or when its hold runs out", async () => {
  const gw = await gateway({ limits: { secondMs: 100, maxHoldSeconds: 5 } });
  const { client } = await open(gw);
  client.take();

  // Held for up to four "seconds"; the broker writes after a moment.
  let started = Date.now();
  const held = exchange(gw, client, { hold: 4 });
  await until(() => gw.stats().held === 1, "the request is held");
  gw.broker.write("for you");
  await held;
  assert.ok(Date.now() - started < 350, "it left when the bytes came, not when the hold ran out");
  assert.equal(client.take().toString(), "for you");

  // Nothing comes: it leaves when the hold runs out, with nothing in it.
  started = Date.now();
  const empty = await exchange(gw, client, { hold: 2, want: 400 });
  assert.ok(Date.now() - started >= 180, "it waited for its hold");
  assert.equal(empty.body.length, 400);
  assert.equal(client.take().length, 0);

  // A hold longer than the gateway allows is cut to that.
  started = Date.now();
  await exchange(gw, client, { hold: 200 });
  assert.ok(Date.now() - started < 5000, "held for the gateway's bound, not the request's");

  // With bytes already waiting, a request that could be held is answered at once.
  gw.broker.write("waiting");
  await sleep(150);
  started = Date.now();
  await exchange(gw, client, { hold: 4 });
  assert.ok(Date.now() - started < 350);
  assert.equal(client.take().toString(), "waiting");
});

test("the broker's stream waits while the client is a window behind, and all of it arrives in order", async () => {
  const gw = await gateway();
  const { client } = await open(gw);
  client.take();
  const sent = crypto.randomBytes(40_000);
  gw.broker.write(sent);
  const got: Buffer[] = [];
  let size = 0;
  for (let i = 0; i < 100 && size < sent.length; i++) {
    await exchange(gw, client, { want: 3000, hold: 1 });
    const bytes = client.take();
    size += bytes.length;
    got.push(bytes);
  }
  assert.ok(Buffer.concat(got).equals(sent));
});

test("a session is forgotten when idle, and sooner when it never makes a request", async () => {
  const gw = await gateway({ limits: { idleMs: 600, firstRequestMs: 80 } });
  const never = await open(gw);
  const active = await open(gw);
  assert.equal((await exchange(gw, active.client)).status, 200);
  await sleep(200);
  assert.equal((await exchange(gw, never.client)).status, 404, "no request within the first bound");
  assert.equal((await exchange(gw, active.client)).status, 200, "idle for less than the bound");
  assert.equal(gw.stats().sessions, 1);
  await sleep(750);
  assert.equal((await exchange(gw, active.client)).status, 404);
  assert.deepEqual(gw.ended(), ["idle", "idle"]);
  await until(() => gw.broker.sockets.every((s) => s.destroyed), "the broker's streams are closed");
});

test("when the broker closes its stream the next answer says so and is the last", async () => {
  const gw = await gateway({ limits: { secondMs: 40 } });
  const { client } = await open(gw);
  gw.broker.hangUp();
  await sleep(100);
  await exchange(gw, client);
  assert.equal(client.closed, CLOSE_BROKER);
  assert.equal((await exchange(gw, client)).status, 404);

  // A request that was being held learns it at once.
  const second = await open(gw);
  const held = exchange(gw, second.client, { hold: 50 });
  await until(() => gw.stats().held === 1, "the request is held");
  gw.broker.hangUp();
  await held;
  assert.equal(second.client.closed, CLOSE_BROKER);

  // A broker whose stream is reset is a broker that closed it.
  const third = await open(gw);
  gw.broker.reset();
  await exchange(gw, third.client, { hold: 50 });
  assert.equal(third.client.closed, CLOSE_BROKER);
  assert.deepEqual(gw.ended(), ["broker", "broker", "broker"]);
  assert.equal(gw.stats().sessions, 0);
});

test("a broker that stops reading ends the session before its bytes fill memory", async () => {
  const window = 256 * 1024;
  const gw = await gateway({ broker: { stall: true }, limits: { windowBytes: window, upstreamBufferBytes: 1 } });
  const { client } = await open(gw, { window });
  let status = 200;
  // The kernel's buffers take the first megabytes; then the bytes wait in this process.
  for (let i = 0; i < 400 && status === 200; i++) {
    client.send(crypto.randomBytes(200_000));
    status = (await exchange(gw, client, { size: 250_000 })).status;
  }
  assert.equal(status, 404);
  assert.deepEqual(gw.ended(), ["stalled"]);
  assert.equal(gw.stats().sessions, 0);
});

test("a broker that refuses the CONNECT ends the session in the opening's answer", async () => {
  const gw = await gateway({ broker: { refuse: true } });
  const { client } = await open(gw);
  assert.equal(client.closed, CLOSE_BROKER);
  assert.equal(gw.stats().sessions, 0);
  assert.equal((await exchange(gw, client)).status, 404);
});

test("an opening is answered without a CONNACK when the broker is slow to give one", async () => {
  const gw = await gateway({ broker: { connack: false }, limits: { connackWaitMs: 40 } });
  const started = Date.now();
  const { client } = await open(gw);
  assert.ok(Date.now() - started >= 35);
  assert.equal(client.take().length, 0);
  gw.broker.write(CONNACK);
  await exchange(gw, client, { hold: 5 });
  assert.ok(client.take().equals(CONNACK), "it rides the first answer after it");
});

test("a client's close ends the session and the broker's stream", async () => {
  const gw = await gateway({ limits: { secondMs: 40 } });
  const { client } = await open(gw);
  // Another request is being held when the close arrives.
  const { name, body } = client.request(400, 50, 300);
  const held = post(gw.port, body);
  await until(() => gw.stats().held === 1, "the request is held");
  client.close(0);
  assert.equal((await exchange(gw, client)).status, 200);
  assert.equal((await held).status, 404, "what the session held is answered as a request for it now is");
  client.failed(name);
  await until(() => gw.broker.sockets[0]!.destroyed, "the broker's stream is closed");
  assert.equal((await exchange(gw, client)).status, 404);
  assert.deepEqual(gw.ended(), ["client"]);
});

test("a client that breaks the protocol inside its session ends it", async () => {
  const gw = await gateway();
  const kem: Kem = { encapsulate: (pk) => core.hqcEncapsulate(pk), decapsulate: (s, ct) => core.hqcDecapsulate(s, ct) };
  const initiator = new HqnInitiator(KEY.publicKey(), { kem, version: HQH_VERSION, label: HQH_PROLOGUE_LABEL });
  const msg1 = initiator.writeMessage1(openingPayload(400, CONNECT));
  const opened = await post(gw.port, openingRequest(3, msg1, 15_200));
  assert.equal(opened.status, 200);
  const { payload: id, transport } = initiator.readMessage2(readOpeningAnswer(opened.body).msg2);
  const session = new HideSession(transport.send, transport.recv, id);
  const ask = (want: number) =>
    sessionRequest(
      id,
      session.seal(
        [
          { type: "ack", received: 0n },
          { type: "answer", want, hold: 0 },
        ],
        300,
      ).bytes,
    );
  assert.equal((await post(gw.port, ask(400))).status, 200);
  // A request that opens and does not say the size of its answer.
  const rogue = sessionRequest(id, session.seal([{ type: "ack", received: 0n }], 300).bytes);
  assert.equal((await post(gw.port, rogue)).status, 404);
  assert.deepEqual(gw.ended(), ["protocol"]);
  assert.equal((await post(gw.port, ask(400))).status, 404, "the session is gone");
  assert.equal(gw.stats().sessions, 0);
  await until(() => gw.broker.sockets[0]!.destroyed, "the broker's stream is closed");
});

test("a client that is cut off in the middle of a body costs nothing", async () => {
  const gw = await gateway();
  const socket = net.connect(gw.port, "127.0.0.1");
  await new Promise<void>((r) => socket.once("connect", () => r()));
  socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\n`);
  socket.write(crypto.randomBytes(100));
  await sleep(30);
  socket.resetAndDestroy();
  await sleep(30);
  assert.deepEqual(gw.stats(), { sessions: 0, halfOpen: 0, held: 0, refused: {} });
  const { client } = await open(gw);
  assert.equal((await exchange(gw, client)).status, 200);
});

test("sessions are counted on the address the web server reports", async () => {
  const gw = await gateway({ limits: { sessionsPerIp: 2, maxSessions: 3 } });
  const opening = (ip: string) =>
    post(gw.port, core.HideOpening.start(KEY.publicKey(), 600, CONNECT, 15_000, WINDOW).takeBody(), {
      headers: { "x-real-ip": ip },
    });
  assert.equal((await opening("203.0.113.9")).status, 200);
  assert.equal((await opening("203.0.113.9")).status, 200);
  assert.equal((await opening("203.0.113.9")).status, 404, "a third from one address");
  assert.equal((await opening("203.0.113.10")).status, 200);
  assert.equal((await opening("203.0.113.11")).status, 404, "a fourth in the process");
  assert.deepEqual(gw.refusals(), ["ip-connections", "sessions"]);
  assert.equal(gw.events.filter((e) => e.t === "established" && e.ip === "203.0.113.9").length, 2);
});

test("a seventeenth request in flight is refused, and a held one whose client left is owed nothing", async () => {
  const gw = await gateway({ limits: { secondMs: 1000 } });
  const { client } = await open(gw);
  const aborts: http.ClientRequest[] = [];
  const held = Array.from({ length: 16 }, () => {
    const { body } = client.request(400, 50, 300);
    return post(gw.port, body, { sent: (req) => aborts.push(req) }).catch(() => null);
  });
  await until(() => gw.stats().held === 16, "sixteen are held");
  // The client counts one as failed and asks again: the gateway still owes sixteen.
  client.failed(0n);
  const { name, body } = client.request(400, 0, 300);
  assert.equal((await post(gw.port, body)).status, 404);
  client.failed(name);

  // One of the held requests' connections goes away.
  aborts[3]!.destroy();
  await until(() => gw.stats().held === 15, "the gateway owes one answer less");
  client.failed(3n);
  assert.equal((await exchange(gw, client)).status, 200, "so the next request is read");

  // The listener stops: what it held is answered as an unknown path.
  gw.close();
  const answers = await Promise.all(held);
  assert.equal(answers.filter((a) => a?.status === 404).length, 15);
  assert.deepEqual(gw.stats().sessions, 0);
  assert.deepEqual(gw.ended(), ["shutdown"]);
});

test("an opening is refused when the gateway cannot serve it, and costs nothing once its client has left", async () => {
  const overloaded = await gateway({ decapsulate: () => Promise.reject(new Error("queue full")) });
  const body = () => core.HideOpening.start(KEY.publicKey(), 600, CONNECT, 15_000, WINDOW).takeBody();
  assert.equal((await post(overloaded.port, body())).status, 404);
  assert.deepEqual(overloaded.refusals(), ["overloaded"]);

  const noBroker = await gateway({ upstreamPort: 1 });
  assert.equal((await post(noBroker.port, body())).status, 404);
  assert.deepEqual(noBroker.refusals(), ["upstream"]);
  assert.deepEqual([noBroker.stats().sessions, noBroker.stats().halfOpen], [0, 0]);

  // An answer of a size the gateway does not give.
  const small = await gateway({ limits: { bodyBytes: 15_500 } });
  const tooLarge = core.HideOpening.start(KEY.publicKey(), 16_000, CONNECT, 15_000, WINDOW).takeBody();
  assert.equal((await post(small.port, tooLarge)).status, 404);
  assert.deepEqual(small.refusals(), ["noise"]);

  // The client leaves while its opening is being decapsulated.
  let release: (s: HqnSecret) => void = () => {};
  let ciphertext: Buffer = Buffer.alloc(0);
  const slow = await gateway({
    decapsulate: (ct) =>
      new Promise((resolve) => {
        ciphertext = ct;
        release = resolve;
      }),
  });
  let request: http.ClientRequest | undefined;
  const gone = post(slow.port, body(), { sent: (req) => (request = req) }).catch(() => "gone");
  await until(() => ciphertext.length > 0, "the decapsulation started");
  assert.equal(slow.stats().halfOpen, 1);
  request!.destroy();
  assert.equal(await gone, "gone");
  await until(() => connections(slow.server) === 0, "the gateway saw its client leave");
  release(await KEY.decapsulate(ciphertext));
  await until(() => slow.stats().halfOpen === 0, "the handshake is over");
  assert.equal(slow.stats().sessions, 0);
  await until(
    () => slow.broker.sockets.length === 1 && slow.broker.sockets[0]!.destroyed,
    "the broker's stream is closed",
  );
  assert.equal(slow.broker.received.length, 0, "no CONNECT was sent for a client that left");
});
