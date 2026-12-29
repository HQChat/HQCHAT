// The addon's two ends of an hqh/1 session: against each other, and the Rust
// gateway end against the TS reference (services/server/test/reference/protocol/hide.ts).
// Run from services/server after core/hqchat-node/build.sh:
//
//   node --import tsx --test ../../core/hqchat-node/test/*.test.ts

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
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
