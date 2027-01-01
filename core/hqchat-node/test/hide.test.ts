// The addon's two ends of an hqh/1 session: against each other, and the Rust
// gateway end against the TS reference (services/server/test/reference/protocol/hide.ts).
// Run from services/server after core/hqchat-node/build.sh:
//
//   node --import tsx --test ../../core/hqchat-node/test/*.test.ts

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  HideSession,
  HQH_PROLOGUE_LABEL,
  HQH_VERSION,
  type HideRecord,
  openingPayload,
  openingRequest,
  readOpeningAnswer,
  readRecords,
  sessionRequest,
} from "../../../services/server/test/reference/protocol/hide";
import { HqnInitiator, type Kem } from "../../../services/server/test/reference/protocol/noise";

const require = createRequire(__filename);
const core = require("../hqchat_node.node");

const LIMITS = { window: 4096, maxWant: 20_000 };
const pair = new core.GatewayKeyPair({ keyId: 3, x25519: randomBytes(32), hqcSeed: randomBytes(32) });
const server = pair.publicKey();

/** The gateway's side of an opening request, up to the answer. */
async function accept(body: Buffer, limits = LIMITS) {
  const { keyId, msg1 } = core.hideReadOpeningRequest(body);
  assert.equal(keyId, 3);
  const accepting = new core.HideAccepting(pair, msg1);
  const accepted = accepting.finish(await pair.decapsulate(accepting.ciphertext()), limits);
  return { accepting, accepted, want: accepted.want as number, end: accepted.takeEnd() };
}

/** Both ends of a session whose opening went through. */
async function opened() {
  const opening = core.HideOpening.start(server, 600, Buffer.from("CONNECT"), 15_000, LIMITS.window);
  const { want, end: gateway } = await accept(opening.takeBody());
  const client = opening.finish(gateway.openingAnswer(want));
  return { client, gateway };
}

test("a session opens and carries the stream in bodies of the sizes asked", async () => {
  assert.equal(core.HQH_VERSION, HQH_VERSION);
  const opening = core.HideOpening.start(server, 600, Buffer.from("CONNECT"), 15_000, LIMITS.window);
  const body: Buffer = opening.takeBody();
  assert.equal(body.length, 15_000);

  const { accepted, want, end: gateway } = await accept(body);
  assert.equal(want, 600);
  assert.equal(accepted.takeConnect().toString(), "CONNECT");
  gateway.send(Buffer.from("CONNACK"));
  const answer: Buffer = gateway.openingAnswer(want);
  assert.equal(answer.length, 600);

  const client = opening.finish(answer);
  assert.ok(client.id.equals(gateway.id));
  assert.equal(client.id.length, 16);
  assert.equal(client.take().toString(), "CONNACK");

  client.send(Buffer.from("SUBSCRIBE"));
  const first = client.request(900, 7, 700);
  assert.equal(first.name, 0n, "the first request is chunk 0");
  assert.equal(first.body.length, 700);
  assert.ok(core.hideSessionIdOf(first.body).equals(gateway.id));
  assert.equal(client.inFlight, 1);
  const request = gateway.request(first.body);
  assert.deepEqual(request, { name: 0n, want: 900, hold: 7 });
  assert.equal(gateway.take().toString(), "SUBSCRIBE");
  assert.equal(gateway.inFlight, 1);

  gateway.send(Buffer.from("SUBACK"));
  // The request acknowledged the CONNACK; the SUBACK waits for an answer.
  assert.deepEqual([gateway.backlog, gateway.unsent], [6, 6]);
  const second: Buffer = gateway.answer(request);
  assert.equal(second.length, 900);
  assert.equal(gateway.inFlight, 0);
  assert.equal(client.answered(first.name, second), true);
  assert.equal(client.take().toString(), "SUBACK");
  assert.deepEqual([client.inFlight, client.backlog, client.unsent], [0, 0, 0]);
  assert.deepEqual([client.closed, gateway.closed], [null, null]);
});

test("close crosses both ways, and a failed request is reported", async () => {
  const { client, gateway } = await opened();
  client.send(Buffer.from("hello"));
  const lost = client.request(100, 0, 200);
  client.failed(lost.name);
  assert.equal(client.unsent, 5);

  client.close(1);
  const next = client.request(100, 0, 200);
  const request = gateway.request(next.body);
  assert.equal(gateway.take().toString(), "hello");
  assert.equal(gateway.closed, 1);
  // The report got there first: the lost request is never opened.
  assert.equal(gateway.request(lost.body), null);

  gateway.close(2);
  assert.equal(client.answered(next.name, gateway.answer(request)), true);
  assert.equal(client.closed, 2);

  // An answer in which nothing opens is a failed request, not an error.
  const again = client.request(100, 0, 200);
  assert.equal(client.answered(again.name, Buffer.alloc(100, 0x3c)), false);
  assert.equal(client.inFlight, 0);
  // A request whose connection went away is owed nothing.
  const gone = client.request(100, 0, 200);
  gateway.request(gone.body);
  assert.equal(gateway.inFlight, 1);
  gateway.dropped(gone.name);
  assert.equal(gateway.inFlight, 0);
});

test("what is not the session's to read is null, and nothing is taken twice", async () => {
  const { client, gateway } = await opened();
  const other = await opened();
  const theirs = other.client.request(100, 0, 200);
  assert.equal(gateway.request(theirs.body), null, "another session's id");
  // The other session's request under this session's id: nothing opens.
  const forged = Buffer.concat([gateway.id, theirs.body.subarray(16)]);
  assert.equal(gateway.request(forged), null);
  assert.equal(gateway.request(Buffer.alloc(8)), null, "too short for an id");
  assert.equal(core.hideSessionIdOf(Buffer.alloc(15)), null);
  assert.equal(gateway.inFlight, 0);

  const mine = client.request(100, 0, 200);
  assert.notEqual(gateway.request(mine.body), null);
  assert.equal(gateway.request(mine.body), null, "a replay");

  const opening = core.HideOpening.start(server, 600, Buffer.alloc(0), 15_000, LIMITS.window);
  const { accepting, accepted, want, end } = await accept(opening.takeBody());
  assert.throws(() => opening.takeBody(), /taken/);
  assert.throws(() => accepted.takeEnd(), /taken/);
  accepted.takeConnect();
  assert.throws(() => accepted.takeConnect(), /taken/);
  assert.throws(() => accepting.ciphertext(), /finished/);
  assert.throws(() => accepting.finish(core.HqnSecret.fromBytes(Buffer.alloc(32)), LIMITS), /finished/);
  const answer = end.openingAnswer(want);
  assert.throws(() => end.openingAnswer(want), /answered once/);
  opening.finish(answer);
  assert.throws(() => opening.finish(answer), /finished/);
});

test("an opening that is wrong is refused at the step that can tell", async () => {
  assert.throws(() => core.hideReadOpeningRequest(Buffer.from([HQH_VERSION, 3, 0])), /too short/);
  const opening = core.HideOpening.start(server, 600, Buffer.from("CONNECT"), 15_000, LIMITS.window);
  const body: Buffer = opening.takeBody();
  const wrongVersion = Buffer.from(body);
  wrongVersion[0] = 2;
  assert.throws(() => core.hideReadOpeningRequest(wrongVersion), /unknown version/);

  const { msg1 } = core.hideReadOpeningRequest(body);
  const bent = Buffer.from(msg1);
  bent[40]! ^= 1;
  assert.throws(() => new core.HideAccepting(pair, bent), /Authentication/);
  const accepting = new core.HideAccepting(pair, msg1);
  assert.throws(() => accepting.finish(core.HqnSecret.fromBytes(Buffer.alloc(32)), LIMITS), /Authentication/);

  // An answer larger than the gateway gives.
  await assert.rejects(accept(body, { window: 4096, maxWant: 599 }), /a size the gateway does not give/);
  // A body too small for the first message, a key that is not one, a bent answer.
  assert.throws(() => core.HideOpening.start(server, 600, Buffer.alloc(0), 100, 4096), /smaller than the first message/);
  assert.throws(() => core.HideOpening.start({ ...server, x25519: Buffer.alloc(31) }, 600, Buffer.alloc(0), 15_000, 4096));
  assert.throws(() => core.HideOpening.start({ ...server, hqc: Buffer.alloc(10) }, 600, Buffer.alloc(0), 15_000, 4096));
  const { want, end } = await accept(body);
  const answer: Buffer = end.openingAnswer(want);
  answer[20]! ^= 1;
  assert.throws(() => opening.finish(answer), /Authentication/);
});

test("a request's name is a u64, and nothing else", async () => {
  const { client, gateway } = await opened();
  const { name, body } = client.request(100, 0, 200);
  const request = gateway.request(body);
  for (const bad of [-1n, 1n << 64n]) {
    assert.throws(() => gateway.answer({ ...request, name: bad }), /u64/);
    assert.throws(() => gateway.dropped(bad), /u64/);
    assert.throws(() => client.failed(bad), /u64/);
    assert.throws(() => client.answered(bad, Buffer.alloc(100)), /u64/);
  }
  // The largest u64 is a name like another: unknown here, so nothing changes.
  gateway.dropped((1n << 64n) - 1n);
  client.failed((1n << 64n) - 1n);
  assert.deepEqual([gateway.inFlight, client.inFlight], [1, 1]);
  assert.equal(client.answered(name, gateway.answer(request)), true);
  // Too small a body, and a request the gateway refuses.
  assert.throws(() => client.request(100, 0, 20), /do not fit/);
  const tooLarge = client.request(LIMITS.maxWant + 1, 0, 200);
  assert.throws(() => gateway.request(tooLarge.body), /a size the gateway does not give/);
});

test("the Rust gateway end speaks to the TS reference", async () => {
  const kem: Kem = {
    encapsulate: (pk) => core.hqcEncapsulate(pk),
    decapsulate: (s, ct) => core.hqcDecapsulate(s, ct),
  };
  const initiator = new HqnInitiator(server, { kem, version: HQH_VERSION, label: HQH_PROLOGUE_LABEL });
  const msg1 = initiator.writeMessage1(openingPayload(400, Buffer.from("CONNECT")));
  const { accepted, want, end: gateway } = await accept(openingRequest(3, msg1, 15_200));
  assert.equal(accepted.takeConnect().toString(), "CONNECT");
  gateway.send(Buffer.from("CONNACK"));

  const { msg2, area } = readOpeningAnswer(gateway.openingAnswer(want));
  const { payload, transport } = initiator.readMessage2(msg2);
  assert.ok(payload.equals(gateway.id));
  const session = new HideSession(transport.send, transport.recv, payload);
  const records = (body: Buffer): HideRecord[] => session.open(body).flatMap((c) => readRecords(c.plaintext));
  assert.deepEqual(records(area), [
    { type: "ack", received: 0n },
    { type: "data", offset: 0n, bytes: Buffer.from("CONNACK") },
  ]);

  const sealed = session.seal(
    [
      { type: "ack", received: 7n },
      { type: "answer", want: 300, hold: 0 },
      { type: "data", offset: 0n, bytes: Buffer.from("PUBLISH") },
    ],
    500,
  );
  const request = gateway.request(sessionRequest(payload, sealed.bytes));
  assert.deepEqual(request, { name: sealed.n, want: 300, hold: 0 });
  assert.equal(gateway.take().toString(), "PUBLISH");
  assert.equal(gateway.backlog, 0, "the reference's ack was read");
  gateway.send(Buffer.from("PUBACK"));
  const answer: Buffer = gateway.answer(request);
  assert.equal(answer.length, 300);
  assert.deepEqual(records(answer), [
    { type: "ack", received: 7n },
    { type: "data", offset: 7n, bytes: Buffer.from("PUBACK") },
  ]);
});

// ── The engine in hide mode ─────────────────────────────────────────────────

type Asked = { kind: string; req: number; path: string; body?: Buffer; waitMs?: number; state?: string };

test("an Engine in hide mode reaches the gateway's end through request bodies and nothing else", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-node-hide-"));
  try {
    const now = 1_790_000_000_000;
    const origin = "https://hqchat.test";
    const e = new core.Engine({ serverUrl: origin, profileId: "hidden", dir, hide: true });
    e.createIdentity(now);
    const limits = { window: 256 * 1024, maxWant: 256 * 1024 };

    /** The API's answers a sign-in needs; everything else is an empty object. */
    const api = (x: Asked): object => {
      const body = x.body?.length ? JSON.parse(x.body.toString()) : {};
      if (x.path === "/auth/init") {
        return { ct: core.authChallenge(Buffer.from(body.pk, "hex"), origin).ct.toString("base64") };
      }
      if (x.path === "/auth/verify") {
        const at = Math.floor(now / 1000);
        return { id: e.myId(), sessionToken: "t".repeat(32), serverTime: at, mqttKeyId: "1".repeat(32), mqttKeyExpiresAt: at + 43_200 };
      }
      if (x.path === "/auth/transport") {
        const keys = [{ keyId: 3, x25519: server.x25519.toString("base64"), hqc: server.hqc.toString("base64") }];
        return {
          hqn: { enabled: true, host: "gw.hqchat.test", port: 443, addrs: ["203.0.113.7"], ws: "/hqn", keys },
          hide: { path: "/sync", idle: 300, window: limits.window, hold: 60, body: limits.maxWant },
        };
      }
      return {};
    };

    const seen: Asked[] = [];
    const carried: Asked[] = [];
    /** Carries out what the engine asks until only bodies for the carrier are left. */
    const settle = (effects: Asked[]) => {
      const queue = [...effects];
      for (let x = queue.shift(); x; x = queue.shift()) {
        seen.push(x);
        if (x.kind === "http") queue.push(...e.onHttp(x.req, 200, Buffer.from(JSON.stringify(api(x))), now));
        if (x.kind === "carry") carried.push(x);
      }
    };
    settle(e.start(now, "wired"));

    // One body left, the opening: to the carrier's path, with a time to wait.
    assert.equal(carried.length, 1);
    const opening = carried[0]!;
    assert.equal(opening.path, "/sync");
    // The first request of a page that opens, with room for the handshake.
    const size = opening.body?.length ?? 0;
    assert.ok(size >= 16 * 1024 && size <= limits.maxWant, `${size}`);
    assert.equal(opening.waitMs, 15_000);

    // The gateway's end accepts it: inside is an MQTT CONNECT.
    const { accepted, want, end: gateway } = await accept(opening.body!, limits);
    const connect: Buffer = accepted.takeConnect();
    assert.equal(connect[0], 0x10);
    gateway.send(Buffer.from([0x20, 0x02, 0x00, 0x00]));
    settle(e.onHttp(opening.req, 200, gateway.openingAnswer(want), now));
    assert.ok(seen.some((x) => x.kind === "connection" && x.state === "connected"));

    // What the engine says next crosses in session requests, when the
    // sending rule makes them: the rest of the page, over the next seconds.
    // A SUBSCRIBE is the first thing they carry.
    for (let at = now; at <= now + 10_000; at += 50) settle(e.tick(at));
    assert.ok(carried.length > 1);
    let stream = Buffer.alloc(0);
    for (const x of carried.slice(1)) {
      assert.equal(x.path, "/sync");
      assert.ok(core.hideSessionIdOf(x.body).equals(gateway.id));
      const request = gateway.request(x.body);
      assert.ok(request);
      // None waits at the gateway: each asks for its answer at once.
      assert.equal(request.hold, 0);
      assert.equal(x.waitMs, 15_000);
      stream = Buffer.concat([stream, gateway.take()]);
    }
    assert.equal(stream[0], 0x82);

    // No connection was ever asked for, and nothing names the gateway.
    assert.deepEqual(
      seen.filter((x) => ["open", "write", "close"].includes(x.kind)),
      [],
    );
    assert.ok(!JSON.stringify(seen.filter((x) => x.kind !== "http")).includes("gw.hqchat.test"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- presence sorted out of the stream ------------------------------------------------

const ME = "5dee4dd60ff8d0ba9900fe91e90e0dcf65f0570d42c431f727d0300dd70dc431";

/** A short QoS 0 PUBLISH, as the app writes one. */
/** A QoS 0 publish, retained as presence is. */
function publish(topic: string, payload: string | Buffer): Buffer {
  const body = Buffer.concat([Buffer.from([0, topic.length]), Buffer.from(topic), Buffer.from(payload)]);
  const length: number[] = [];
  let left = body.length;
  do {
    const byte = left % 128;
    left = Math.floor(left / 128);
    length.push(left > 0 ? byte | 0x80 : byte);
  } while (left > 0);
  return Buffer.concat([Buffer.from([0x31, ...length]), body]);
}

/** The QoS 0 publishes of a stream that holds nothing else. */
function readPublishes(stream: Buffer): { topic: string; payload: Buffer }[] {
  const out = [];
  let at = 0;
  while (at < stream.length) {
    let [length, shift, used] = [0, 0, 1];
    for (;;) {
      const byte = stream[at + used++]!;
      length += (byte & 0x7f) << shift;
      shift += 7;
      if (!(byte & 0x80)) break;
    }
    const body = stream.subarray(at + used, at + used + length);
    const topic = body.subarray(2, 2 + body.readUInt16BE(0));
    out.push({ topic: topic.toString(), payload: Buffer.from(body.subarray(2 + topic.length)) });
    at += used + length;
  }
  return out;
}

test("the addon sorts a session's presence out of its stream", () => {
  const split = new core.HidePresenceSplit();
  const message = publish("cv/abc/1", "sealed");
  const online = publish(`u/${ME}/presence`, '{"online":true}');
  const ping = Buffer.from([0xc0, 0x00]);
  const stream = Buffer.concat([ping, online, message]);
  const first = split.push(stream.subarray(0, 20));
  assert.ok(first.now.equals(ping));
  assert.equal(first.presence, undefined);
  const second = split.push(stream.subarray(20));
  assert.ok(second.now.equals(message));
  assert.ok(second.presence.equals(online));
  const none = split.push(Buffer.alloc(0));
  assert.deepEqual([none.now.length, none.presence], [0, undefined]);
});

test("the addon holds a session's files at the gateway: a PUT passed on, a piece served in slices", () => {
  const split = new core.HidePresenceSplit();
  const files = new core.HideFiles("https://media.example");
  const edge = new core.HideEdge();
  const FREE = 1 << 30;

  // An upload: a head, then the bytes, in the client's stream beside a message.
  const body = randomBytes(40_000);
  const head = publish("$hide/put/7/head", `40000\nhttps://media.example/up/ab?sig=1\ncontent-length: 40000`);
  const data = [body.subarray(0, 30_000), body.subarray(30_000)].map((slice) => publish("$hide/put/7/data", slice));
  const message = publish("cv/abc/1", "sealed");
  const sorted = split.push(Buffer.concat([head, data[0], message, data[1]]));
  assert.ok(sorted.now.equals(message), "only the message is the broker's");
  assert.equal(sorted.aside.length, 3);
  const [open, first, last] = sorted.aside.map((packet: Buffer) => files.take(packet, FREE));
  assert.deepEqual(
    [open.kind, open.job, open.url, open.headers, open.length],
    ["putOpen", 7n, "https://media.example/up/ab?sig=1", [["content-length", "40000"]], 40_000],
  );
  assert.deepEqual([first.kind, first.job, first.last], ["putData", 7n, false]);
  assert.deepEqual([last.kind, last.last], ["putData", true]);
  assert.ok(Buffer.concat([first.bytes, last.bytes]).equals(body));
  assert.equal(files.held, 0, "an upload's bytes go on: none stays");
  // One byte more than it said, and the upload is given up.
  const [more] = split.push(publish("$hide/put/7/data", "x")).aside;
  assert.deepEqual([files.take(more, FREE).kind, files.take(more, FREE)], ["putStop", null]);
  assert.equal(readPublishes(files.fill(4096))[0].payload.toString(), "0");
  const [again] = split.push(head).aside;
  assert.equal(files.take(again, FREE).kind, "putOpen");
  files.putDone(7n, 200);
  const done = readPublishes(files.fill(4096))[0];
  assert.deepEqual([done.topic, done.payload.toString()], ["$hide/put/7/done", "200"]);

  // A piece of a download: asked for, read once, written back to fit each room.
  const [ask] = split.push(publish("$hide/get/8/head", "4096 50000\nhttps://media.example/ff")).aside;
  const get = files.take(ask, FREE);
  assert.deepEqual(
    [get.kind, get.job, get.url, get.from, get.most],
    ["get", 8n, "https://media.example/ff", 4096, 50_000],
  );
  assert.equal(files.held, 50_000, "room is kept for what was asked");
  const blob = randomBytes(50_000);
  files.got(8n, 206, 900_000, blob);
  assert.equal(files.pending, true);
  const back: Buffer[] = [];
  let headSeen = "";
  while (files.pending) {
    const out = files.fill(9000);
    assert.ok(out.length <= 9000 && out.length > 0);
    for (const p of readPublishes(out)) {
      if (p.topic === "$hide/get/8/head") headSeen = p.payload.toString();
      else back.push(p.payload);
    }
  }
  assert.equal(headSeen, "206 50000 900000");
  assert.ok(Buffer.concat(back).equals(blob));
  assert.equal(files.held, 0);

  // Outside the base, or past the room the gateway has: refused, never asked.
  const [away] = split.push(publish("$hide/get/9/head", "0 10\nhttps://elsewhere.example/ff")).aside;
  assert.equal(files.take(away, FREE), null);
  const [large] = split.push(publish("$hide/get/10/head", "0 5000\nhttps://media.example/ff")).aside;
  assert.equal(files.take(large, 4999), null);
  assert.deepEqual(
    readPublishes(files.fill(4096)).map((p) => [p.topic, p.payload.toString()]),
    [
      ["$hide/get/9/head", "0 0 0"],
      ["$hide/get/10/head", "0 0 0"],
    ],
  );
  // A gateway with no media base carries no file.
  const none = new core.HideFiles("");
  assert.equal(none.take(ask, FREE), null);
  assert.equal(none.pending, true);
  // A job is a u64.
  assert.throws(() => files.putDone(-1n, 200), /u64/);
  assert.throws(() => files.got(2n ** 64n, 200, 1, Buffer.alloc(1)), /u64/);

  // The broker's stream stands between two packets only at their ends.
  assert.equal(edge.whole, true);
  edge.push(message.subarray(0, 5));
  assert.equal(edge.whole, false);
  edge.push(message.subarray(5));
  assert.equal(edge.whole, true);
});

test("the addon acknowledges presence that asked, lets a piece go, and knows a session the broker accepted", () => {
  // Presence at QoS 1: handed over as a QoS 0 publish, with the acknowledgement to write back.
  const split = new core.HidePresenceSplit();
  const online = publish(`u/${ME}/presence`, '{"online":true}');
  const topicEnd = 4 + online.readUInt16BE(2);
  const asked = Buffer.concat([
    Buffer.from([0x33, online[1]! + 2]),
    online.subarray(2, topicEnd),
    Buffer.from([0x01, 0x02]),
    online.subarray(topicEnd),
  ]);
  const sorted = split.push(asked);
  assert.equal(sorted.now.length, 0);
  assert.ok(sorted.presence.equals(online));
  assert.ok(sorted.acks.equals(Buffer.from([0x40, 0x02, 0x01, 0x02])));
  assert.equal(split.push(online).acks.length, 0, "presence that asked for nothing is given nothing");
  // The broker's stream is inside a packet only while one passes through.
  const message = publish("cv/abc/1", "sealed");
  assert.equal(split.between, true);
  split.push(message.subarray(0, 12));
  assert.equal(split.between, false);
  split.push(message.subarray(12));
  assert.equal(split.between, true);

  // A piece that was read and is let go: its room comes back, its download ends as failed.
  const files = new core.HideFiles("https://media.example");
  const [ask] = split.push(publish("$hide/get/3/head", "0 5000\nhttps://media.example/ff")).aside;
  files.take(ask, 1 << 30);
  assert.equal(files.fetched, 0, "asked for, not read yet");
  files.got(3n, 200, 5000, randomBytes(5000));
  assert.deepEqual([files.fetched, files.held], [5000, 5000]);
  files.letGo();
  assert.deepEqual([files.fetched, files.held], [0, 0]);
  assert.deepEqual(
    readPublishes(files.fill(4096)).map((p) => [p.topic, p.payload.toString()]),
    [
      ["$hide/get/3/head", "200 5000 5000"],
      ["$hide/get/3/head", "0 0 0"],
    ],
    "the second word ends the download the first one announced",
  );

  // The broker's first four bytes say whether it took the session.
  const edge = new core.HideEdge();
  assert.equal(edge.accepted, null);
  edge.push(Buffer.from([0x20, 0x02]));
  assert.equal(edge.accepted, null, "not before the answer is whole");
  edge.push(Buffer.from([0x01, 0x00]));
  assert.equal(edge.accepted, true);
  const refused = new core.HideEdge();
  refused.push(Buffer.from([0x20, 0x02, 0x00, 0x05]));
  assert.equal(refused.accepted, false);
});

// --- the sending rule on paper --------------------------------------------------------

const KEPT_PROFILE = path.join(__dirname, "../../hqchat-engine/profiles/feed-site.json");

test("the addon runs the sending rule on paper: the same seed gives the same session", () => {
  const quiet = core.shapeSimulate(null, 7n, 120_000, []);
  assert.deepEqual(core.shapeSimulate(null, 7n, 120_000, []), quiet);
  assert.notDeepEqual(core.shapeSimulate(null, 8n, 120_000, []), quiet);
  assert.equal(quiet[0].at, 0, "the opening is the first request");
  assert.ok(quiet[0].up >= 16 * 1024, "with room for the handshake");
  assert.ok(quiet.length > 10);
  for (const shot of quiet) {
    assert.ok(shot.at >= 0 && shot.at <= 120_000);
    assert.ok(shot.up >= 1024 && shot.up <= 256 * 1024, `${shot.up}`);
    assert.ok(shot.down >= 1024 && shot.down <= 256 * 1024, `${shot.down}`);
  }
  // The built-in profile is the kept file: naming it changes nothing.
  const kept = fs.readFileSync(KEPT_PROFILE, "utf8");
  assert.deepEqual(core.shapeSimulate(kept, 7n, 120_000, []), quiet);
  // What is not a whole profile counts as none.
  assert.deepEqual(core.shapeSimulate("{}", 7n, 120_000, []), quiet);
  assert.deepEqual(core.shapeSimulate("not json", 7n, 120_000, []), quiet);
  // Another profile gives another session.
  const lighter = JSON.parse(kept);
  lighter.scroll.down = lighter.fetch.down;
  assert.notDeepEqual(core.shapeSimulate(JSON.stringify(lighter), 7n, 120_000, []), quiet);
});

test("on paper, what a person writes leaves within the deadline and a receipt changes nothing", () => {
  const quiet = core.shapeSimulate(null, 21n, 600_000, []);
  const at = 400_000;
  const next = (shots: { at: number }[]) => shots.find((s) => s.at >= at)!.at;
  const written = core.shapeSimulate(null, 21n, 600_000, [{ at, bytes: 400, urgent: true }]);
  assert.ok(next(written) - at <= 3000, `${next(written) - at} ms`);
  assert.ok(next(quiet) - at > 3000, "where nothing was due that soon");
  const receipt = core.shapeSimulate(null, 21n, 600_000, [{ at, bytes: 400, urgent: false }]);
  assert.deepEqual(receipt, quiet);
  assert.throws(() => core.shapeSimulate(null, -1n, 1000, []), /u64/);
  assert.throws(() => core.shapeSimulate(null, 1n << 64n, 1000, []), /u64/);
});
