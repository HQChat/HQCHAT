// noise-gw's hide carrier (gateway/hide.ts): one MQTT stream across the bodies
// of POST requests. Driven over real loopback HTTP against a fake broker, with
// the core's client end on the other side and real HQC.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { after, test } from "node:test";
import { core, type HideClientEnd, type HqnSecret } from "@hqchat/common/core";
import {
  CLOSE_BROKER,
  createHideListener,
  DEFAULT_HIDE_LIMITS,
  type HideEvent,
  type HideLimits,
} from "../../src/gateway/hide";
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
  /** How a delay for presence is drawn. */
  draw?: (below: number) => number;
  broker?: BrokerOptions;
  decapsulate?: (ct: Buffer) => Promise<HqnSecret>;
  upstreamPort?: number;
  /** The media domain's origin: with it, the gateway carries files. */
  media?: string;
}

async function gateway(o: Options = {}) {
  const broker = await fakeBroker(o.broker);
  const events: HideEvent[] = [];
  const gw = createHideListener({
    path: PATH,
    keys: new Map([[KEY.keyId, KEY]]),
    decapsulate: (_k, ct) => (o.decapsulate ? o.decapsulate(ct) : KEY.decapsulate(ct)),
    upstream: { host: "127.0.0.1", port: o.upstreamPort ?? broker.port },
    // Presence is kept back only in the tests about it: the others write
    // streams that are not MQTT, and close when they end.
    limits: { windowBytes: WINDOW, connackWaitMs: 200, presenceDelayMs: 0, ...(o.limits ?? {}) },
    onEvent: (e) => events.push(e),
    ...(o.draw ? { draw: o.draw } : {}),
    ...(o.media ? { mediaBase: o.media } : {}),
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
  o: { want?: number; window?: number; ip?: string } = {},
): Promise<{ client: HideClientEnd; answer: Answer }> {
  const opening = core.HideOpening.start(KEY.publicKey(), o.want ?? 600, CONNECT, 15_000, o.window ?? WINDOW);
  const answer = await post(gw.port, opening.takeBody(), o.ip ? { headers: { "x-real-ip": o.ip } } : {});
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
  assert.deepEqual(gw.stats(), { sessions: 1, halfOpen: 0, held: 0, leaving: 0, filesBytes: 0, refused: {} });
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

test("a session ends when the broker closes its stream, and a request in hand says so", async () => {
  const gw = await gateway({ limits: { secondMs: 40 } });
  // With no request in hand the session is forgotten at once: the next
  // request is one for a session that is not there.
  const { client } = await open(gw);
  gw.broker.hangUp();
  await until(() => gw.stats().sessions === 0, "the session is forgotten when the stream closes");
  assert.deepEqual(gw.ended(), ["broker"]);
  assert.equal((await exchange(gw, client)).status, 404);

  // A request that was being held learns it at once, and is the last.
  const second = await open(gw);
  const held = exchange(gw, second.client, { hold: 50 });
  await until(() => gw.stats().held === 1, "the request is held");
  gw.broker.hangUp();
  await held;
  assert.equal(second.client.closed, CLOSE_BROKER);
  assert.equal(gw.stats().sessions, 0);
  assert.equal((await exchange(gw, second.client)).status, 404);

  // A broker whose stream is reset is a broker that closed it.
  const third = await open(gw);
  const waiting = exchange(gw, third.client, { hold: 50 });
  await until(() => gw.stats().held === 1, "the request is held");
  gw.broker.reset();
  await waiting;
  assert.equal(third.client.closed, CLOSE_BROKER);
  assert.deepEqual(gw.ended(), ["broker", "broker", "broker"]);
  assert.equal(gw.stats().sessions, 0);
});

/** A CONNACK that refuses: the return code of a client that is not authorized. */
const REFUSAL = Buffer.from([0x20, 0x02, 0x00, 0x05]);

test("the broker has twice the time its own check of a CONNECT may take before a session is forgotten", () => {
  // The CONNECT travels in the opening and goes to the broker before the
  // opening is answered: the wait is the broker's check with the auth
  // service, and that check has its own limit in the broker's configuration.
  const conf = fs.readFileSync(path.join(__dirname, "../../../../infra/emqx/emqx.conf"), "utf8");
  const checks = [...conf.matchAll(/request_timeout = "(\d+)s"/g)].map((m) => Number(m[1]) * 1000);
  assert.ok(checks.length > 0, "the broker's configuration gives its check a limit");
  assert.ok(DEFAULT_HIDE_LIMITS.acceptMs >= 2 * Math.max(...checks), `${DEFAULT_HIDE_LIMITS.acceptMs} ms`);
});

test("a session the broker has not accepted lives a few seconds and no longer", async () => {
  const { draw } = drawing(5000);
  const gw = await gateway({
    broker: { connack: false },
    limits: { connackWaitMs: 20, acceptMs: 250, idleMs: 60_000, firstRequestMs: 60_000, presenceDelayMs: 10_000 },
    draw,
  });
  // The broker says nothing: requests are answered meanwhile, then the
  // session is forgotten and its stream closed, with nothing to wait for.
  const silent = await open(gw);
  const opened = Date.now();
  assert.equal((await exchange(gw, silent.client)).status, 200);
  await until(() => gw.stats().sessions === 0, "the session is forgotten");
  assert.ok(Date.now() - opened >= 200, "not before its time");
  assert.ok(Date.now() - opened < 1500, "and not at the pace of an idle session");
  assert.deepEqual(gw.ended(), ["unaccepted"]);
  assert.equal(gw.stats().leaving, 0);
  await until(() => gw.broker.sockets[0]!.destroyed, "the broker's stream is closed");
  assert.equal((await exchange(gw, silent.client)).status, 404);

  // The broker refuses and leaves its stream open: no acceptance either.
  await open(gw);
  gw.broker.write(REFUSAL);
  await until(() => gw.stats().sessions === 0, "the session is forgotten");
  assert.deepEqual(gw.ended(), ["unaccepted", "unaccepted"]);

  // The broker accepts late, and in two halves: from then on the session
  // is one like any other.
  const late = await open(gw);
  gw.broker.write(CONNACK.subarray(0, 3));
  await sleep(60);
  gw.broker.write(CONNACK.subarray(3));
  await sleep(400);
  assert.equal(gw.stats().sessions, 1);
  await exchange(gw, late.client);
  assert.ok(late.client.take().equals(CONNACK));
  assert.deepEqual(gw.ended(), ["unaccepted", "unaccepted"]);
});

test("sessions are counted for a network as well as for an address", async () => {
  const gw = await gateway({ limits: { sessionsPerIp: 2, sessionsPerPrefix: 3 } });
  const opening = (ip: string) =>
    post(gw.port, core.HideOpening.start(KEY.publicKey(), 600, CONNECT, 15_000, WINDOW).takeBody(), {
      headers: { "x-real-ip": ip },
    });
  // Three addresses of one /56, then a fourth.
  for (const ip of ["2001:db8:aa:bb00::1", "2001:db8:aa:bb01::1", "2001:db8:aa:bbff:1:2:3:4"]) {
    assert.equal((await opening(ip)).status, 200, ip);
  }
  assert.equal((await opening("2001:db8:aa:bb02::9")).status, 404, "a fourth address of the /56");
  assert.equal((await opening("2001:db8:aa:cc00::1")).status, 200, "another /56");
  // The same for a /24.
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
    assert.equal((await opening(ip)).status, 200, ip);
  }
  assert.equal((await opening("198.51.100.200")).status, 404, "a fourth address of the /24");
  assert.equal((await opening("198.51.101.1")).status, 200, "the next /24");
  assert.deepEqual(gw.refusals(), ["prefix-connections", "prefix-connections"]);

  // A session that ends gives its network's place back.
  const one = await gateway({ limits: { sessionsPerPrefix: 1 } });
  const first = await open(one, { ip: "2001:db8:1:2::1" });
  assert.equal(
    (await post(one.port, Buffer.from(first.answer.body), { headers: { "x-real-ip": "2001:db8:1:2::2" } })).status,
    404,
  );
  first.client.close(0);
  await exchange(one, first.client);
  assert.equal(one.stats().sessions, 0);
  const again = await open(one, { ip: "2001:db8:1:2::2" });
  assert.equal(again.answer.status, 200);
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
  assert.deepEqual(gw.stats(), { sessions: 0, halfOpen: 0, held: 0, leaving: 0, filesBytes: 0, refused: {} });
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

// --- presence, kept back -----------------------------------------------------------

const ME = "5dee4dd60ff8d0ba9900fe91e90e0dcf65f0570d42c431f727d0300dd70dc431";

/** A QoS 0 PUBLISH, as the app writes a short one. */
function publish(topic: string, payload: string, retain = false): Buffer {
  const body = Buffer.concat([Buffer.from([0, topic.length]), Buffer.from(topic), Buffer.from(payload)]);
  return Buffer.concat([Buffer.from([retain ? 0x31 : 0x30, body.length]), body]);
}
const presence = (word: string) => publish(`u/${ME}/presence`, word, true);
const PING = Buffer.from([0xc0, 0x00]);

/** What the broker got after the CONNECT. */
const afterConnect = (gw: Gateway) => Buffer.concat(gw.broker.received).subarray(CONNECT.length);

/** Draws for the test: each delay in turn, the last one from then on. */
function drawing(...delays: number[]) {
  const asked: number[] = [];
  let n = 0;
  const draw = (below: number) => {
    asked.push(below);
    return delays[Math.min(n++, delays.length - 1)]!;
  };
  return { draw, asked };
}

test("a session's presence reaches the broker a drawn time later, and everything else at once", async () => {
  const { draw, asked } = drawing(250);
  const gw = await gateway({ limits: { presenceDelayMs: 10_000 }, draw });
  const { client } = await open(gw);
  const message = publish("cv/abc/1", "sealed");
  const online = presence('{"online":true}');
  client.send(Buffer.concat([message, online, PING]));
  const sent = Date.now();
  await exchange(gw, client, { size: 700 });
  const rest = Buffer.concat([message, PING]);
  await until(() => afterConnect(gw).equals(rest), "what is not presence goes at once");
  assert.ok(Date.now() - sent < 200, "well before the presence is due");
  assert.deepEqual(asked, [10_001], "any delay up to the bound, the bound included");
  await until(() => afterConnect(gw).equals(Buffer.concat([rest, online])), "the presence follows");
  assert.ok(Date.now() - sent >= 240, `after the drawn time, not ${Date.now() - sent} ms`);
  assert.deepEqual(gw.ended(), []);
});

/** A presence PUBLISH that asks for an acknowledgement under `id`, as the app writes its own. */
function asked(word: string, id: number): Buffer {
  const topic = `u/${ME}/presence`;
  const body = Buffer.concat([
    Buffer.from([0, topic.length]),
    Buffer.from(topic),
    Buffer.from([id >> 8, id & 0xff, ...Buffer.from(word)]),
  ]);
  return Buffer.concat([Buffer.from([0x33, body.length]), body]);
}
const puback = (id: number) => Buffer.from([0x40, 0x02, id >> 8, id & 0xff]);

test("presence that asks for an acknowledgement is kept back too, and the gateway acknowledges it", async () => {
  const { draw } = drawing(250);
  const gw = await gateway({ limits: { presenceDelayMs: 10_000 }, draw });
  const { client } = await open(gw);
  client.take();
  client.send(Buffer.concat([asked('{"s":"online"}', 0x0102), PING]));
  const sent = Date.now();
  await exchange(gw, client, { size: 700 });
  // The acknowledgement rides the answer of the very request that brought
  // the word: the broker has not heard it yet.
  assert.ok(client.take().equals(puback(0x0102)), "the gateway's own acknowledgement");
  await until(() => afterConnect(gw).equals(PING), "what is not presence goes at once");
  assert.ok(Date.now() - sent < 200, "well before the presence is due");
  // The broker then hears the same word, asking for nothing back.
  const plain = presence('{"s":"online"}');
  await until(() => afterConnect(gw).equals(Buffer.concat([PING, plain])), "the presence follows");
  assert.ok(Date.now() - sent >= 240, `after the drawn time, not ${Date.now() - sent} ms`);
  assert.deepEqual(gw.ended(), []);
});

test("presence kept back goes to the broker between two of the client's packets, never inside one", async () => {
  const message = publish("cv/abc/0", "x".repeat(100));
  const word = '{"s":"online"}';
  // Kept for a drawn time, and due while a packet of the client's is half sent.
  const { draw } = drawing(100);
  const kept = await gateway({ limits: { presenceDelayMs: 10_000 }, draw });
  // Kept for no time at all, and read in the same bytes as the packet's start.
  const unkept = await gateway({ limits: { presenceDelayMs: 0 } });
  for (const [gw, first] of [
    [kept, asked(word, 7)],
    [unkept, presence(word)],
  ] as const) {
    const { client } = await open(gw);
    client.take();
    client.send(Buffer.concat([first, message.subarray(0, 40)]));
    await exchange(gw, client, { size: 700 });
    await until(() => afterConnect(gw).length > 0, "the packet's start goes at once");
    await sleep(250);
    assert.ok(afterConnect(gw).equals(message.subarray(0, 40)), "the presence waits for the packet to end");
    client.send(message.subarray(40));
    await exchange(gw, client, { size: 700 });
    await until(() => afterConnect(gw).length > message.length, "the presence follows");
    assert.ok(afterConnect(gw).equals(Buffer.concat([message, presence(word)])), "the packet whole, then the presence");
    assert.deepEqual(gw.ended(), []);
  }
});

test("acknowledgements wait for the broker's packet to end, and a client that piles them up ends its session", async () => {
  const gw = await gateway({ limits: { presenceDelayMs: 10_000 }, draw: () => 5000 });
  const { client } = await open(gw);
  client.take();
  // The broker is in the middle of a packet: nothing may go between its halves.
  const message = publish("cv/abc/0", "sealed, and long enough to cut");
  gw.broker.write(message.subarray(0, 10));
  await sleep(30);
  const words = Array.from({ length: 64 }, (_, i) => asked("1", i + 1));
  client.send(Buffer.concat(words));
  while (client.unsent > 0) await exchange(gw, client, { want: 2000, size: 8000 });
  assert.ok(client.take().equals(message.subarray(0, 10)), "half a packet, and no acknowledgement beside it");
  gw.broker.write(message.subarray(10));
  await sleep(30);
  // A small answer takes the acknowledgements that fit whole; the rest follow.
  await exchange(gw, client, { want: 200 });
  const first = client.take();
  assert.ok(first.subarray(0, message.length - 10).equals(message.subarray(10)), "the broker's packet ends first");
  const some = first.subarray(message.length - 10);
  assert.ok(some.length > 0 && some.length % 4 === 0 && some.length < 64 * 4, `${some.length} bytes of whole ones`);
  await exchange(gw, client, { want: 2000 });
  const all = Buffer.concat([some, client.take()]);
  assert.ok(all.equals(Buffer.concat(words.map((_, i) => puback(i + 1)))), "every one, in order");

  // Sixty-five that cannot be written: more than a session may leave waiting.
  gw.broker.write(message.subarray(0, 10));
  await sleep(30);
  client.send(Buffer.concat([...words, asked("1", 65)]));
  let last = 200;
  while (last === 200 && client.unsent > 0) last = (await exchange(gw, client, { size: 8000 })).status;
  assert.equal(last, 404);
  assert.deepEqual(gw.ended(), ["protocol"]);
  assert.deepEqual(gw.refusals(), ["protocol"]);
});

test("a later word takes the place of presence still kept, and goes no earlier than it would have", async () => {
  const { draw } = drawing(300, 0);
  const gw = await gateway({ limits: { presenceDelayMs: 1000 }, draw });
  const { client } = await open(gw);
  const sent = Date.now();
  client.send(presence('{"online":true}'));
  await exchange(gw, client);
  const offline = presence('{"online":false}');
  client.send(offline);
  await exchange(gw, client);
  await until(() => afterConnect(gw).length > 0, "one word reaches the broker");
  assert.ok(afterConnect(gw).equals(offline), "the last one, alone");
  assert.ok(Date.now() - sent >= 290, "no earlier than the first was due");
  // Once nothing is kept, the next is timed by its own draw.
  const back = presence('{"online":true}');
  client.send(back);
  await exchange(gw, client);
  await until(() => afterConnect(gw).equals(Buffer.concat([offline, back])), "the next word");
});

test("a session the client ends leaves its broker stream open a drawn time, and says nothing it still kept", async () => {
  const { draw } = drawing(5000, 300);
  const gw = await gateway({ limits: { presenceDelayMs: 10_000 }, draw });
  const { client } = await open(gw);
  client.send(Buffer.concat([PING, presence('{"online":true}')]));
  await exchange(gw, client);
  client.close(0);
  const ended = Date.now();
  await exchange(gw, client);
  assert.deepEqual(gw.ended(), ["client"]);
  assert.deepEqual(gw.stats(), { sessions: 0, halfOpen: 0, held: 0, leaving: 1, filesBytes: 0, refused: {} });
  const up = gw.broker.sockets.at(-1)!;
  // What the broker still sends is for nobody.
  gw.broker.write("PUBLISH for a client that left");
  await sleep(150);
  assert.equal(up.destroyed, false, "the broker has not been told yet");
  await until(() => up.destroyed, "the stream closes");
  assert.ok(Date.now() - ended >= 290, "after the drawn time");
  assert.ok(afterConnect(gw).equals(PING), "the presence it kept was never said");
  await until(() => gw.stats().leaving === 0, "and the stream is forgotten");
});

test("a session that went silent or broke the protocol is closed toward the broker a drawn time later too", async () => {
  const { draw } = drawing(200);
  const gw = await gateway({ limits: { presenceDelayMs: 10_000, idleMs: 50 }, draw });
  const silent = await open(gw);
  await exchange(gw, silent.client);
  await until(() => gw.ended().length === 1, "the session is forgotten");
  assert.deepEqual(gw.ended(), ["idle"]);
  assert.equal(gw.stats().leaving, 1);
  assert.equal(gw.broker.sockets.at(-1)!.destroyed, false);
  await until(() => gw.broker.sockets.at(-1)!.destroyed, "then its stream closes");

  const { client } = await open(gw);
  // A second close, with another reason: the client broke the protocol.
  client.close(0);
  const first = client.request(400, 0, 300);
  assert.equal((await post(gw.port, first.body)).status, 200);
  assert.equal((await post(gw.port, first.body)).status, 404);
  await until(() => gw.stats().leaving === 0, "every stream closes in the end");
});

test("a broker that closes, or a process that stops, is not waited for", async () => {
  const { draw, asked } = drawing(5000);
  const gw = await gateway({ limits: { presenceDelayMs: 10_000 }, draw });
  await open(gw);
  gw.broker.hangUp();
  await until(() => gw.ended().length === 1, "the session ends with its broker stream");
  assert.deepEqual(gw.ended(), ["broker"]);
  assert.equal(gw.stats().leaving, 0);

  // A stream that lingers when its broker closes it is forgotten at once.
  const left = await open(gw);
  left.client.close(0);
  await exchange(gw, left.client);
  assert.equal(gw.stats().leaving, 1);
  gw.broker.hangUp();
  await until(() => gw.stats().leaving === 0, "forgotten when the broker closes it");

  // Stopping ends live sessions and lingering streams alike, now.
  const live = await open(gw);
  live.client.send(presence('{"online":true}'));
  await exchange(gw, live.client);
  const lingering = await open(gw);
  lingering.client.close(0);
  await exchange(gw, lingering.client);
  assert.equal(gw.stats().leaving, 1);
  gw.close();
  assert.deepEqual(gw.stats(), { sessions: 0, halfOpen: 0, held: 0, leaving: 0, filesBytes: 0, refused: {} });
  assert.deepEqual(gw.ended(), ["broker", "client", "client", "shutdown"]);
  await until(() => gw.broker.sockets.every((s) => s.destroyed), "every stream is closed");
  assert.deepEqual(asked, [10_001, 10_001, 10_001], "two closes and one presence were drawn for");
});

test("the delay is drawn from the system's generator when none is given", async () => {
  const gw = await gateway({ limits: { presenceDelayMs: 40 } });
  const { client } = await open(gw);
  const online = presence('{"online":true}');
  client.send(online);
  await exchange(gw, client);
  await until(() => afterConnect(gw).equals(online), "within the bound");
});

// ── Files ───────────────────────────────────────────────────────────────────

/** A QoS 0 PUBLISH of any length. */
function packet(topic: string, payload: string | Buffer): Buffer {
  const body = Buffer.concat([Buffer.from([0, topic.length]), Buffer.from(topic), Buffer.from(payload)]);
  const length: number[] = [];
  let left = body.length;
  do {
    const byte = left % 128;
    left = Math.floor(left / 128);
    length.push(left > 0 ? byte | 0x80 : byte);
  } while (left > 0);
  return Buffer.concat([Buffer.from([0x30, ...length]), body]);
}

/** The PUBLISH packets of a stream that holds nothing else, and what is left of a last one cut short. */
function packets(stream: Buffer): { read: { topic: string; payload: Buffer }[]; rest: Buffer } {
  const read = [];
  let at = 0;
  for (;;) {
    let [length, shift, used, whole] = [0, 0, 1, false];
    while (at + used < stream.length && !whole) {
      const byte = stream[at + used++]!;
      length += (byte & 0x7f) << shift;
      shift += 7;
      whole = !(byte & 0x80);
    }
    if (!whole || at + used + length > stream.length) return { read, rest: stream.subarray(at) };
    const body = stream.subarray(at + used, at + used + length);
    const topic = body.subarray(2, 2 + body.readUInt16BE(0));
    read.push({ topic: topic.toString(), payload: Buffer.from(body.subarray(2 + topic.length)) });
    at += used + length;
  }
}

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** A fake media domain: says what it was asked, answers what a test tells it to. */
async function mediaOrigin() {
  const requests: Seen[] = [];
  const routes = new Map<string, (res: http.ServerResponse, req: http.IncomingMessage) => void>();
  let dropped = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    res.on("close", () => {
      if (!res.writableEnded) dropped++;
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      requests.push({ method: req.method ?? "", url, headers: req.headers, body: Buffer.concat(chunks) });
      const route = routes.get(url.split("?")[0]!);
      if (typeof route === "function") route(res, req);
      else res.writeHead(404).end("no such blob");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  toClose.push({
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  });
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return {
    base,
    requests,
    routes,
    dropped: () => dropped,
    /** Serves `blob` at `path` as a media domain does: the range asked for, and the length of the whole. */
    serve: (path: string, blob: Buffer) =>
      routes.set(path, (res, req) => {
        const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "") ?? [];
        if (first === undefined) {
          res.writeHead(200).end(blob);
          return;
        }
        const end = Math.min(Number(last), blob.length - 1);
        res.writeHead(206, { "content-range": `bytes ${first}-${end}/${blob.length}` });
        res.end(blob.subarray(Number(first), end + 1));
      }),
    stop: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** A hide session on a gateway that carries files, its CONNACK read. */
async function filing(o: Options & { origin?: Awaited<ReturnType<typeof mediaOrigin>> } = {}) {
  const origin = o.origin ?? (await mediaOrigin());
  const gw = await gateway({ media: origin.base, ...o });
  const { client } = await open(gw);
  client.take();
  let stream: Buffer = Buffer.alloc(0);
  /** One exchange; the packets its answer completed. */
  const turn = async (want = 2000, size = 300) => {
    const answer = await exchange(gw, client, { want, size });
    assert.equal(answer.status, 200);
    const { read, rest } = packets(Buffer.concat([stream, client.take()]));
    stream = rest;
    return read;
  };
  /** What came back while the client was sending: a refusal rides the very request that asked. */
  let early: { topic: string; payload: Buffer }[] = [];
  /** Exchanges until a packet on `topic` came; every packet read since the last send. */
  const await_ = async (topic: string, want = 2000) => {
    const all = early;
    early = [];
    for (let i = 0; i < 400; i++) {
      if (all.some((p) => p.topic === topic)) return all;
      all.push(...(await turn(want)));
      await sleep(5);
    }
    throw new Error(`nothing came on ${topic}`);
  };
  /** Writes into the client's stream and sends it in as many requests as it takes. */
  const send = async (bytes: Buffer) => {
    client.send(bytes);
    while (client.unsent > 0) early.push(...(await turn(400, 16_000)));
  };
  const text = (all: { topic: string; payload: Buffer }[], topic: string) =>
    all.find((p) => p.topic === topic)?.payload.toString();
  return { gw, origin, client, turn, send, text, until: await_ };
}

test("a file goes up through the gateway: one PUT with exactly the headers given, its answer back in the stream", async () => {
  const f = await filing();
  f.origin.routes.set("/up/ab12", (res) => res.writeHead(200).end("stored"));
  const body = crypto.randomBytes(40_000);
  const url = `${f.origin.base}/up/ab12?exp=9&sig=c0ffee`;
  const head = [
    "40000",
    url,
    "content-type: application/octet-stream",
    "content-length: 40000",
    "if-none-match: *",
    "x-amz-content-sha256: UNSIGNED-PAYLOAD",
  ].join("\n");
  const message = packet("cv/abc/1", "sealed");
  await f.send(
    Buffer.concat([
      packet("$hide/put/7/head", head),
      packet("$hide/put/7/data", body.subarray(0, 15_000)),
      message,
      packet("$hide/put/7/data", body.subarray(15_000)),
    ]),
  );
  const all = await f.until("$hide/put/7/done");
  assert.equal(f.text(all, "$hide/put/7/done"), "200");
  assert.equal(f.origin.requests.length, 1);
  const put = f.origin.requests[0]!;
  assert.deepEqual([put.method, put.url], ["PUT", "/up/ab12?exp=9&sig=c0ffee"]);
  assert.ok(put.body.equals(body));
  assert.equal(put.headers["content-type"], "application/octet-stream");
  assert.equal(put.headers["content-length"], "40000");
  assert.equal(put.headers["if-none-match"], "*");
  assert.equal(put.headers["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
  // Nothing of the client's own: no cookie, no address, no name of the app.
  assert.deepEqual(
    Object.keys(put.headers).filter((h) => /cookie|forwarded|authorization|x-real-ip|referer/.test(h)),
    [],
  );
  // The broker got the message and nothing of the file.
  assert.ok(afterConnect(f.gw).equals(message));
  assert.equal(f.gw.stats().filesBytes, 0, "nothing is kept once the answer is in");
});

test("a piece of a file comes down in the room the answers have left, between two of the broker's packets", async () => {
  const f = await filing();
  const blob = crypto.randomBytes(50_000);
  f.origin.serve("/ff00", blob);
  await f.send(packet("$hide/get/8/head", `0 60000\n${f.origin.base}/ff00`));
  await until(() => f.gw.stats().filesBytes === 50_000, "the piece is with the gateway");
  const asked = f.origin.requests[0]!;
  assert.deepEqual([asked.method, asked.url, asked.headers.range], ["GET", "/ff00", "bytes=0-59999"]);
  assert.equal(asked.headers["accept-encoding"], "identity");

  // The broker is in the middle of a packet: no slice may go between its halves.
  const message = packet("cv/abc/0", crypto.randomBytes(900));
  f.gw.broker.write(message.subarray(0, 400));
  await sleep(30);
  assert.deepEqual(await f.turn(9000), [], "half a packet, and nothing of the file beside it");
  f.gw.broker.write(message.subarray(400));
  await sleep(30);
  const first = await f.turn(9000);
  assert.equal(first[0]!.topic, "cv/abc/0", "the broker's packet goes first");
  assert.ok(first[0]!.payload.equals(message.subarray(message.length - 900)));
  assert.equal(first[1]!.topic, "$hide/get/8/head");
  assert.equal(first[1]!.payload.toString(), "206 50000 50000");

  const got: Buffer[] = first.slice(2).map((p) => p.payload);
  for (let i = 0; i < 40 && Buffer.concat(got).length < blob.length; i++) {
    const more = await f.turn(9000);
    assert.ok(more.every((p) => p.topic === "$hide/get/8/data"));
    got.push(...more.map((p) => p.payload));
  }
  assert.ok(Buffer.concat(got).equals(blob));
  assert.equal(f.gw.stats().filesBytes, 0);
  assert.deepEqual(f.gw.ended(), []);
});

test("a file larger than a piece is read a piece at a time, each where the one before ended", async () => {
  const f = await filing();
  const blob = crypto.randomBytes(150_000);
  f.origin.serve("/ff00", blob);
  const got: Buffer[] = [];
  for (const [from, most] of [
    [0, 65_536],
    [65_536, 65_536],
    [131_072, 65_536],
  ] as const) {
    await f.send(packet("$hide/get/8/head", `${from} ${most}\n${f.origin.base}/ff00`));
    const all = await f.until("$hide/get/8/head", 70_000);
    const length = Math.min(most, blob.length - from);
    assert.equal(f.text(all, "$hide/get/8/head"), `206 ${length} 150000`);
    assert.ok(f.gw.stats().filesBytes <= 65_536, "one piece at most is here");
    const piece = all.filter((p) => p.topic === "$hide/get/8/data").map((p) => p.payload);
    while (Buffer.concat(piece).length < length) {
      piece.push(...(await f.turn(70_000)).map((p) => p.payload));
    }
    got.push(...piece);
  }
  assert.ok(Buffer.concat(got).equals(blob));
  assert.deepEqual(
    f.origin.requests.map((r) => r.headers.range),
    ["bytes=0-65535", "bytes=65536-131071", "bytes=131072-196607"],
  );

  // A media domain that ignores the range answers the whole file: that is
  // the piece only when it was asked from the start and fits.
  f.origin.routes.set("/whole", (res) => res.writeHead(200).end(blob.subarray(0, 900)));
  await f.send(packet("$hide/get/1/head", `0 1000\n${f.origin.base}/whole`));
  assert.equal(f.text(await f.until("$hide/get/1/head"), "$hide/get/1/head"), "200 900 900");
  await f.send(packet("$hide/get/2/head", `500 1000\n${f.origin.base}/whole`));
  assert.equal(f.text(await f.until("$hide/get/2/head"), "$hide/get/2/head"), "0 0 0");
  // One that answers another range than the one asked, or says none.
  f.origin.routes.set("/other", (res) =>
    res.writeHead(206, { "content-range": "bytes 100-199/5000" }).end(blob.subarray(0, 100)),
  );
  f.origin.routes.set("/unsaid", (res) => res.writeHead(206).end(blob.subarray(0, 100)));
  await f.send(packet("$hide/get/3/head", `0 100\n${f.origin.base}/other`));
  assert.equal(f.text(await f.until("$hide/get/3/head"), "$hide/get/3/head"), "0 0 0");
  await f.send(packet("$hide/get/4/head", `0 100\n${f.origin.base}/unsaid`));
  assert.equal(f.text(await f.until("$hide/get/4/head"), "$hide/get/4/head"), "0 0 0");
  assert.equal(f.gw.stats().filesBytes, 0);
});

test("the gateway asks the media domain and no one else, follows nothing, and reads no more than was asked", async () => {
  const f = await filing();
  const elsewhere = await mediaOrigin();
  elsewhere.routes.set("/ff", (res) => res.writeHead(200).end("not for the gateway"));
  f.origin.routes.set("/away", (res) => res.writeHead(302, { location: `${elsewhere.base}/ff` }).end());
  f.origin.routes.set("/long", (res) => res.writeHead(200).end(crypto.randomBytes(5000)));
  f.origin.routes.set("/up/full", (res) => res.writeHead(403).end("no"));
  const get = (job: number, url: string, max = 1000) => f.send(packet(`$hide/get/${job}/head`, `0 ${max}\n${url}`));

  await get(1, `${elsewhere.base}/ff`);
  assert.equal(f.text(await f.until("$hide/get/1/head"), "$hide/get/1/head"), "0 0 0");
  await get(2, `${f.origin.base}/away`);
  assert.equal(f.text(await f.until("$hide/get/2/head"), "$hide/get/2/head"), "0 0 0");
  await get(3, `${f.origin.base}/long`);
  assert.equal(f.text(await f.until("$hide/get/3/head"), "$hide/get/3/head"), "0 0 0");
  await get(4, `${f.origin.base}/gone`);
  assert.equal(f.text(await f.until("$hide/get/4/head"), "$hide/get/4/head"), "404 0 0");
  // The base as a prefix of another host is not the base.
  await get(5, `${f.origin.base}.example/ff`);
  assert.equal(f.text(await f.until("$hide/get/5/head"), "$hide/get/5/head"), "0 0 0");
  assert.deepEqual(elsewhere.requests, [], "nothing was asked of another host");

  await f.send(
    Buffer.concat([
      packet("$hide/put/6/head", `3\n${f.origin.base}/up/full\ncontent-length: 3`),
      packet("$hide/put/6/data", "abc"),
    ]),
  );
  assert.equal(f.text(await f.until("$hide/put/6/done"), "$hide/put/6/done"), "403");
  // An upload sent on to another address is not followed there.
  f.origin.routes.set("/up/away", (res) => res.writeHead(307, { location: `${elsewhere.base}/ff` }).end());
  await f.send(
    Buffer.concat([
      packet("$hide/put/8/head", `3\n${f.origin.base}/up/away\ncontent-length: 3`),
      packet("$hide/put/8/data", "abc"),
    ]),
  );
  assert.equal(f.text(await f.until("$hide/put/8/done"), "$hide/put/8/done"), "0");
  // One for another host is never opened, and one of no byte is a PUT of none.
  await f.send(packet("$hide/put/9/head", `3\n${elsewhere.base}/up/a`));
  assert.equal(f.text(await f.until("$hide/put/9/done"), "$hide/put/9/done"), "0");
  f.origin.routes.set("/up/none", (res) => res.writeHead(200).end());
  await f.send(packet("$hide/put/10/head", `0\n${f.origin.base}/up/none`));
  assert.equal(f.text(await f.until("$hide/put/10/done"), "$hide/put/10/done"), "200");
  assert.equal(f.origin.requests.at(-1)!.headers["content-length"], "0");
  assert.deepEqual(elsewhere.requests, []);

  // A media domain that does not answer at all.
  f.origin.stop();
  await get(7, `${f.origin.base}/ff00`);
  assert.equal(f.text(await f.until("$hide/get/7/head"), "$hide/get/7/head"), "0 0 0");
  assert.equal(f.gw.stats().filesBytes, 0);
});

test("a media domain that is slow is given up on, and a session that ends takes its requests with it", async () => {
  const f = await filing({ limits: { fileTimeoutMs: 80, presenceDelayMs: 0 } });
  f.origin.routes.set("/slow", () => {});
  await f.send(packet("$hide/get/1/head", `0 1000\n${f.origin.base}/slow`));
  assert.equal(f.text(await f.until("$hide/get/1/head"), "$hide/get/1/head"), "0 0 0");
  assert.equal(f.origin.dropped(), 1);
  // An upload that stands still as long: its client stopped writing.
  await f.send(
    Buffer.concat([
      packet("$hide/put/3/head", `10\n${f.origin.base}/up/still\ncontent-length: 10`),
      packet("$hide/put/3/data", "half"),
    ]),
  );
  assert.equal(f.text(await f.until("$hide/put/3/done"), "$hide/put/3/done"), "0");
  // What it writes after that goes nowhere.
  await f.send(packet("$hide/put/3/data", "theend"));
  assert.deepEqual(f.origin.requests.length, 1, "the upload host never saw a whole request");

  const g = await filing({ origin: f.origin });
  await g.send(
    Buffer.concat([
      packet("$hide/get/2/head", `0 1000\n${f.origin.base}/slow`),
      packet("$hide/put/4/head", `10\n${f.origin.base}/up/still\ncontent-length: 10`),
      packet("$hide/put/4/data", "half"),
    ]),
  );
  await until(() => f.origin.requests.length === 2, "the request is under way");
  assert.equal(g.gw.stats().filesBytes, 1000, "room is kept for what may come");
  g.client.close(0);
  await exchange(g.gw, g.client);
  await until(() => f.origin.dropped() === 2, "the request stops with the session");
  await sleep(120);
  assert.equal(f.origin.requests.length, 2, "and the upload with it");
  assert.equal(g.gw.stats().filesBytes, 0);
  assert.deepEqual(g.gw.ended(), ["client"]);
});

test("past what the gateway may hold a piece is refused, and a gateway told no media domain carries none", async () => {
  const f = await filing({ limits: { filesBytes: 10_000, presenceDelayMs: 0 } });
  f.origin.serve("/ff00", crypto.randomBytes(6000));
  await f.send(packet("$hide/get/1/head", `0 20000\n${f.origin.base}/ff00`));
  assert.equal(f.text(await f.until("$hide/get/1/head"), "$hide/get/1/head"), "0 0 0");
  assert.deepEqual(f.origin.requests, []);
  // One that fits is served, and a second session shares the same room.
  await f.send(packet("$hide/get/3/head", `0 8000\n${f.origin.base}/ff00`));
  await until(() => f.gw.stats().filesBytes === 6000, "held");
  const other = await open(f.gw);
  other.client.take();
  other.client.send(packet("$hide/get/4/head", `0 8000\n${f.origin.base}/ff00`));
  await exchange(f.gw, other.client, { size: 600 });
  let refused: Buffer = Buffer.alloc(0);
  for (let i = 0; i < 50 && !refused.length; i++) {
    await exchange(f.gw, other.client, { want: 600 });
    refused = other.client.take();
  }
  assert.equal(packets(refused).read[0]!.payload.toString(), "0 0 0", "the first session's piece fills the room");
  assert.equal(f.origin.requests.length, 1);

  // An upload holds nothing here, whatever its size: its bytes go on. One
  // the upload host is slow to take is given up before they pile up.
  const slow = await filing({ limits: { uploadBufferBytes: 1000, presenceDelayMs: 0 } });
  await slow.send(
    Buffer.concat([
      packet("$hide/put/2/head", `40000\n${slow.origin.base}/up/ab\ncontent-length: 40000`),
      packet("$hide/put/2/data", crypto.randomBytes(20_000)),
      packet("$hide/put/2/data", crypto.randomBytes(20_000)),
    ]),
  );
  assert.equal(slow.text(await slow.until("$hide/put/2/done"), "$hide/put/2/done"), "0");
  assert.equal(slow.gw.stats().filesBytes, 0);

  // A client that writes more than it said is told so, and its PUT is dropped.
  const over = await filing();
  await over.send(
    Buffer.concat([
      packet("$hide/put/5/head", `3\n${over.origin.base}/up/ab\ncontent-length: 3`),
      packet("$hide/put/5/data", "abcd"),
    ]),
  );
  assert.equal(over.text(await over.until("$hide/put/5/done"), "$hide/put/5/done"), "0");
  await sleep(50);
  assert.deepEqual(over.origin.requests, [], "the upload host saw no request of it");

  // A gateway given something that is no origin asks nothing of anyone.
  const odd = await filing({ media: "nowhere" });
  await odd.send(
    Buffer.concat([packet("$hide/get/1/head", "0 10\nnowhere/ff"), packet("$hide/put/2/head", "3\nnowhere/up/a")]),
  );
  const told = await odd.until("$hide/put/2/done");
  assert.deepEqual([odd.text(told, "$hide/get/1/head"), odd.text(told, "$hide/put/2/done")], ["0 0 0", "0"]);

  const none = await gateway();
  const bare = await open(none);
  bare.client.take();
  bare.client.send(packet("$hide/get/1/head", `0 10\n${f.origin.base}/ff00`));
  await exchange(none, bare.client, { size: 600 });
  let answer: Buffer = Buffer.alloc(0);
  for (let i = 0; i < 50 && !answer.length; i++) {
    await exchange(none, bare.client, { want: 600 });
    answer = bare.client.take();
  }
  assert.equal(packets(answer).read[0]!.payload.toString(), "0 0 0");
  assert.equal(f.origin.requests.length, 1);
});

test("a session the broker has not accepted is given no file, and ends when it asks for one", async () => {
  const origin = await mediaOrigin();
  origin.serve("/ff00", crypto.randomBytes(3000));
  const ask = packet("$hide/get/1/head", `0 3000\n${origin.base}/ff00`);
  for (const said of [null, REFUSAL]) {
    const { draw } = drawing(5000);
    const gw = await gateway({
      media: origin.base,
      broker: { connack: false },
      limits: { connackWaitMs: 20, presenceDelayMs: 10_000 },
      draw,
    });
    const { client } = await open(gw);
    if (said) gw.broker.write(said);
    await sleep(30);
    client.take();
    client.send(ask);
    assert.equal((await exchange(gw, client, { size: 600 })).status, 404);
    assert.deepEqual(gw.ended(), ["protocol"]);
    // The broker never said this client was there: its stream closes now.
    assert.equal(gw.stats().leaving, 0);
    assert.equal(gw.stats().filesBytes, 0);
  }
  await sleep(50);
  assert.deepEqual(origin.requests, [], "the media domain was asked nothing");
});

test("what a session and an address may hold of files is counted as well as what the process may", async () => {
  const origin = await mediaOrigin();
  // A media domain that never answers: what is asked for stays counted.
  origin.routes.set("/slow", () => {});
  const gw = await gateway({
    media: origin.base,
    limits: { filesBytesPerSession: 5000, filesBytesPerIp: 8000, filesBytes: 1_000_000, fileTimeoutMs: 60_000 },
  });
  /** A session from `ip` that asks for `most` bytes under `job`; what it is told within a few requests. */
  const session = async (ip: string) => {
    const { client } = await open(gw, { ip });
    client.take();
    return async (job: number, most: number) => {
      client.send(packet(`$hide/get/${job}/head`, `0 ${most}\n${origin.base}/slow`));
      await exchange(gw, client, { size: 600 });
      let told: Buffer = client.take();
      for (let i = 0; i < 5 && !told.length; i++) {
        await exchange(gw, client, { want: 600 });
        told = client.take();
      }
      return told.length ? packets(told).read[0]!.payload.toString() : null;
    };
  };
  const first = await session("203.0.113.5");
  assert.equal(await first(1, 3000), null, "asked of the media domain");
  assert.equal(await first(2, 3000), "0 0 0", "more than one session may hold");
  assert.equal(await first(3, 2000), null, "what fits is asked for");
  assert.equal(gw.stats().filesBytes, 5000);
  // Another session from the same address shares the address's room.
  const second = await session("203.0.113.5");
  assert.equal(await second(1, 4000), "0 0 0", "more than one address may hold");
  assert.equal(await second(2, 3000), null);
  // Another address has its own.
  const third = await session("203.0.113.6");
  assert.equal(await third(1, 5000), null);
  assert.equal(gw.stats().filesBytes, 13_000);
  assert.equal(origin.requests.length, 4);
  // What a session held is given back when it ends.
  gw.close();
  assert.equal(gw.stats().filesBytes, 0);
});

test("a piece nobody takes for a minute is let go, and one taken slowly is not", async () => {
  const f = await filing({ limits: { pieceIdleMs: 200 } });
  const blob = crypto.randomBytes(3000);
  f.origin.serve("/ff00", blob);
  // Taken a little at a time, for longer than the clock runs: all of it comes.
  await f.send(packet("$hide/get/1/head", `0 3000\n${f.origin.base}/ff00`));
  await until(() => f.gw.stats().filesBytes === 3000, "the piece is with the gateway");
  const started = Date.now();
  const got: Buffer[] = [];
  for (let i = 0; i < 60 && Buffer.concat(got).length < blob.length; i++) {
    const read = await f.turn(420);
    got.push(...read.filter((p) => p.topic === "$hide/get/1/data").map((p) => p.payload));
    await sleep(40);
  }
  assert.ok(Date.now() - started > 300, "slower than the clock");
  assert.ok(Buffer.concat(got).equals(blob));
  assert.equal(f.gw.stats().filesBytes, 0);

  // Its head taken and then nothing: the piece goes, and the download is
  // told it failed in the next answer there is.
  await f.send(packet("$hide/get/2/head", `0 3000\n${f.origin.base}/ff00`));
  await until(() => f.gw.stats().filesBytes === 3000, "the second piece is with the gateway");
  const head = await f.until("$hide/get/2/head", 300);
  assert.equal(f.text(head, "$hide/get/2/head"), "206 3000 3000");
  await until(() => f.gw.stats().filesBytes === 0, "the piece is let go");
  const told = await f.turn(2000);
  assert.deepEqual(
    told.map((p) => [p.topic, p.payload.toString()]),
    [["$hide/get/2/head", "0 0 0"]],
  );
  assert.deepEqual(f.gw.ended(), []);

  // A session that ends stops the clock with it.
  await f.send(packet("$hide/get/3/head", `0 3000\n${f.origin.base}/ff00`));
  await until(() => f.gw.stats().filesBytes === 3000, "the third piece is with the gateway");
  f.gw.close();
  await sleep(250);
  assert.equal(f.gw.stats().filesBytes, 0);
});
