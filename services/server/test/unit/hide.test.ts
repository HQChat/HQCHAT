// hqh/1 framing (test/reference/protocol/hide.ts): the opening, sealed chunks
// with explicit numbers, the replay window, records and filler.
//
// Its bytes are pinned in test/helpers/hide-vectors.json, which the Rust port
// (core/hqchat-protocol/tests/hide_vectors.rs) reads too: two implementations
// agreeing on every byte. The behaviours below are the ones the specification
// (docs/architecture/hide-transport.md) states as rules.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  CHUNK_HEADER_LEN,
  encodeRecords,
  type HideRecord,
  HideSession,
  HQH_PROLOGUE_LABEL,
  HQH_VERSION,
  MAX_CHUNK_CIPHERTEXT,
  MAX_CONNECT,
  MIN_CHUNK_LEN,
  OPENING_ANSWER_HEAD,
  openingAnswer,
  openingPayload,
  openingRequest,
  ReplayWindow,
  readOpeningAnswer,
  readOpeningPayload,
  readOpeningRequest,
  readRecords,
  readSessionRequest,
  SESSION_ID_LEN,
  sessionRequest,
} from "../reference/protocol/hide";
import {
  HQC_CIPHERTEXT_BYTES,
  HQC_PUBLIC_KEY_BYTES,
  HQC_SECRET_KEY_BYTES,
  HqnInitiator,
  HqnResponder,
  type Kem,
  msg1Length,
  NoiseError,
  x25519KeyPair,
} from "../reference/protocol/noise";

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "helpers", "hide-vectors.json"), "utf8"));

const hex = (s: string) => Buffer.from(s, "hex");

/** Records as the vector file writes them: 64-bit fields are decimal strings. */
function recordsOf(list: Array<Record<string, string | number>>): HideRecord[] {
  return list.map((r) => {
    switch (r.type) {
      case "ack":
        return { type: "ack", received: BigInt(r.received as string) };
      case "data":
        return { type: "data", offset: BigInt(r.offset as string), bytes: hex(r.bytesHex as string) };
      case "answer":
        return { type: "answer", want: r.want as number, hold: r.hold as number };
      case "lost":
        return { type: "lost", request: BigInt(r.request as string) };
      default:
        return { type: "close", reason: r.reason as number };
    }
  });
}

interface Opened {
  client: HideSession;
  gateway: HideSession;
  msg1: Buffer;
  msg2: Buffer;
  payload1: Buffer;
}

/** Runs one pinned opening and returns both ends' sessions. */
function open(c: any, label = HQH_PROLOGUE_LABEL): Opened {
  const kem: Kem = {
    encapsulate: () => ({ ct: hex(c.kemCiphertextHex), ss: hex(c.kemSharedSecretHex) }),
    decapsulate: () => hex(c.kemSharedSecretHex),
  };
  const staticKp = x25519KeyPair(hex(c.serverStaticPrivHex));
  const hqc = hex(c.serverHqcPublicHex);
  const client = new HqnInitiator(
    { keyId: c.keyId, x25519: staticKp.pub, hqc },
    { kem, ephemeral: x25519KeyPair(hex(c.clientEphemeralPrivHex)), label, version: HQH_VERSION },
  );
  const payload1 = openingPayload(c.want, hex(c.connectHex));
  const msg1 = client.writeMessage1(payload1);
  const responder = new HqnResponder(
    { keyId: c.keyId, x25519: staticKp, hqc: { pk: hqc, sk: Buffer.alloc(HQC_SECRET_KEY_BYTES) } },
    { kem, label: HQH_PROLOGUE_LABEL, version: HQH_VERSION },
  );
  responder.readMessage1(msg1);
  const id = hex(c.sessionIdHex);
  const { message: msg2, transport: down } = responder.writeMessage2(id, x25519KeyPair(hex(c.serverEphemeralPrivHex)));
  const { payload, transport: up } = client.readMessage2(msg2);
  return {
    client: new HideSession(up.send, up.recv, payload),
    gateway: new HideSession(down.send, down.recv, id),
    msg1,
    msg2,
    payload1,
  };
}

test("the vector file is for this version of the carrier", () => {
  assert.equal(VECTORS.version, 1);
  assert.equal(VECTORS.prologueLabel, HQH_PROLOGUE_LABEL);
  assert.equal(VECTORS.hqhVersion, HQH_VERSION);
  assert.equal(VECTORS.opening.length, 2);
});

test("the pinned openings reproduce byte for byte", () => {
  for (const c of VECTORS.opening) {
    const o = open(c);
    assert.equal(o.payload1.toString("hex"), c.payload1Hex, c.label);
    assert.deepEqual(readOpeningPayload(o.payload1), { want: c.want, connect: hex(c.connectHex) });
    assert.equal(o.msg1.length, c.msg1Length, c.label);
    assert.equal(o.msg1.length, msg1Length(o.payload1.length));

    const request = openingRequest(c.keyId, o.msg1, c.requestSize, hex(c.requestTailHex));
    assert.equal(request.length, c.requestSize, `${c.label}: the request is the size asked for`);
    assert.equal(sha256(request), c.requestSha256, c.label);
    assert.deepEqual(readOpeningRequest(request), { keyId: c.keyId, msg1: o.msg1 });

    assert.equal(o.msg2.toString("hex"), c.msg2Hex, c.label);
    const sealed = o.gateway.seal(recordsOf(c.answer.records), c.want - OPENING_ANSWER_HEAD);
    const answer = openingAnswer(o.msg2, sealed.bytes);
    assert.equal(answer.toString("hex"), c.answerHex, c.label);
    assert.equal(answer.length, c.want, `${c.label}: the answer is the size the client asked for`);
    const read = readOpeningAnswer(answer);
    assert.deepEqual(read.msg2, o.msg2);
    const chunks = o.client.open(read.area);
    assert.equal(chunks.length, 1);
    assert.deepEqual(
      chunks.map((k) => readRecords(k.plaintext)),
      [recordsOf(c.answer.records)],
    );
  }
});

test("the pinned chunks reproduce in both directions", () => {
  for (const c of VECTORS.opening) {
    const o = open(c);
    o.gateway.seal(recordsOf(c.answer.records), c.want - OPENING_ANSWER_HEAD);
    for (const [name, from, to] of [
      ["up", o.client, o.gateway],
      ["down", o.gateway, o.client],
    ] as const) {
      for (const v of c[name]) {
        const sealed = from.seal(recordsOf(v.records), v.room);
        assert.equal(sealed.n.toString(), v.n, `${c.label} ${name}`);
        assert.equal(sealed.bytes.toString("hex"), v.areaHex, `${c.label} ${name} ${v.n}`);
        assert.equal(sealed.bytes.length, v.room);
        const chunks = to.open(sealed.bytes);
        assert.deepEqual(
          chunks.map((k) => k.n.toString()),
          [v.n],
        );
        assert.deepEqual(
          chunks.map((k) => readRecords(k.plaintext)),
          [recordsOf(v.records)],
        );
      }
    }
  }
});

test("the pinned records read back, and a record cut short is refused", () => {
  for (const c of VECTORS.records) {
    const plaintext = hex(c.plaintextHex);
    if (c.error) {
      assert.throws(() => readRecords(plaintext), NoiseError, c.label);
      continue;
    }
    assert.deepEqual(readRecords(plaintext), recordsOf(c.records), c.label);
    if (c.exact) assert.equal(encodeRecords(recordsOf(c.records)).toString("hex"), c.plaintextHex, c.label);
  }
});

test("the replay window accepts each number once, and none below the window", () => {
  for (const c of VECTORS.replay) {
    const w = new ReplayWindow();
    for (const [i, step] of c.steps.entries()) {
      const n = BigInt(step.n);
      assert.equal(w.fresh(n), step.fresh, `${c.label}, step ${i}`);
      if (step.fresh) w.mark(n);
    }
  }
});

test("a body is read chunk by chunk, and stops where the specification says", () => {
  for (const c of VECTORS.reading) {
    const o = open(VECTORS.opening[0]);
    for (const [i, step] of c.steps.entries()) {
      assert.deepEqual(
        o.gateway.open(hex(step.areaHex)).map((k) => k.n.toString()),
        step.opens,
        `${c.label}, step ${i}`,
      );
    }
  }
});

test("a first message made for hqn/1 does not open on the hide carrier", () => {
  assert.throws(() => open(VECTORS.opening[0], "hqchat-noise/1"), NoiseError);
});

test("an area is exactly the room given, whatever the records", () => {
  const { client, gateway } = open(VECTORS.opening[0]);
  const records: HideRecord[] = [
    { type: "ack", received: 7n },
    { type: "answer", want: 4096, hold: 0 },
  ];
  const least = MIN_CHUNK_LEN + encodeRecords(records).length;
  assert.throws(() => client.seal(records, least - 1), NoiseError, "one byte short");
  for (const room of [least, least + 1, least + 2, 1000, 70_000]) {
    const sealed = client.seal(records, room);
    assert.equal(sealed.bytes.length, room);
    const read = gateway.open(sealed.bytes).map((k) => readRecords(k.plaintext));
    assert.deepEqual(read, [records], `room ${room}`);
  }
});

test("room past the largest chunk is random tail, and the chunk still opens", () => {
  const { client, gateway } = open(VECTORS.opening[0]);
  const room = CHUNK_HEADER_LEN + MAX_CHUNK_CIPHERTEXT + 40;
  const tail = Buffer.alloc(40, 0xaa);
  const sealed = client.seal([{ type: "ack", received: 0n }], room, tail);
  assert.equal(sealed.bytes.length, room);
  assert.deepEqual(sealed.bytes.subarray(room - 40), tail);
  assert.equal(gateway.open(sealed.bytes).length, 1);
  assert.throws(() => client.seal([], room, Buffer.alloc(39)), NoiseError, "a tail of the wrong size");
});

test("a chunk opens once, only in its session, and only unchanged", () => {
  const a = open(VECTORS.opening[0]);
  const b = open(VECTORS.opening[1]);
  const sealed = a.client.seal([{ type: "ack", received: 0n }], 64).bytes;
  assert.equal(b.gateway.open(sealed).length, 0, "another session's keys");
  const flipped = Buffer.from(sealed);
  flipped.writeUInt8(flipped.readUInt8(20) ^ 1, 20);
  assert.equal(a.gateway.open(flipped).length, 0, "a changed byte");
  const renumbered = Buffer.from(sealed);
  renumbered.writeUInt8(renumbered.readUInt8(7) ^ 1, 7);
  assert.equal(a.gateway.open(renumbered).length, 0, "a changed number");
  assert.equal(a.gateway.open(sealed).length, 1);
  assert.equal(a.gateway.open(sealed).length, 0, "the same chunk again");
  assert.equal(a.client.open(sealed).length, 0, "its own direction");
});

test("the number that Noise reserves is never used", () => {
  const { client } = open(VECTORS.opening[0]);
  client.__setNextForTesting((1n << 64n) - 2n);
  assert.equal(client.seal([], MIN_CHUNK_LEN).n, (1n << 64n) - 2n);
  assert.throws(() => client.seal([], MIN_CHUNK_LEN), NoiseError);
});

test("the opening's fields are bounded", () => {
  assert.throws(() => openingPayload(1, Buffer.alloc(MAX_CONNECT + 1)), NoiseError);
  assert.throws(() => openingPayload(2 ** 32, Buffer.alloc(1)), NoiseError);
  assert.throws(() => readOpeningPayload(Buffer.alloc(3)), NoiseError);
  assert.throws(() => readOpeningPayload(Buffer.alloc(4 + MAX_CONNECT + 1)), NoiseError);

  const msg1 = Buffer.alloc(msg1Length(4 + 20), 1);
  assert.throws(() => openingRequest(1, msg1, 4 + msg1.length - 1), NoiseError, "smaller than the message");
  const body = openingRequest(1, msg1, 4 + msg1.length + 9, Buffer.alloc(9, 2));
  assert.throws(() => readOpeningRequest(body.subarray(0, 3)), NoiseError);
  assert.throws(() => readOpeningRequest(body.subarray(0, body.length - 10)), NoiseError, "length past the end");
  const other = Buffer.from(body);
  other[0] = 2;
  assert.throws(() => readOpeningRequest(other), NoiseError, "another version");
  const short = Buffer.concat([Buffer.from([1, 1, 0, 10]), Buffer.alloc(10)]);
  assert.throws(() => readOpeningRequest(short), NoiseError, "too short to be a first message");
  const long = Buffer.alloc(4 + msg1Length(4 + MAX_CONNECT) + 1);
  long[0] = 1;
  long.writeUInt16BE(msg1Length(4 + MAX_CONNECT) + 1, 2);
  assert.throws(() => readOpeningRequest(long), NoiseError, "too long to be a first message");

  assert.throws(() => readOpeningAnswer(Buffer.alloc(1)), NoiseError);
  assert.throws(() => readOpeningAnswer(Buffer.from([0, 9, 1, 2])), NoiseError);
});

test("a session request is the id and then the area", () => {
  const id = Buffer.alloc(SESSION_ID_LEN, 9);
  const body = sessionRequest(id, Buffer.from("area"));
  assert.deepEqual(readSessionRequest(body), { id, area: Buffer.from("area") });
  assert.equal(readSessionRequest(body.subarray(0, SESSION_ID_LEN - 1)), null);
  assert.throws(() => sessionRequest(Buffer.alloc(15), Buffer.alloc(0)), NoiseError);
  assert.throws(() => new HideSession(null as never, null as never, Buffer.alloc(15)), NoiseError);
});

test("records refuse fields that do not fit", () => {
  assert.throws(() => encodeRecords([{ type: "data", offset: 0n, bytes: Buffer.alloc(65_536) }]), NoiseError);
  assert.throws(() => encodeRecords([{ type: "answer", want: 2 ** 32, hold: 0 }]), NoiseError);
  assert.throws(() => encodeRecords([{ type: "answer", want: 1, hold: 256 }]), NoiseError);
  assert.throws(() => encodeRecords([{ type: "close", reason: 256 }]), NoiseError);
  assert.throws(() => encodeRecords([{ type: "ack", received: 1n << 64n }]), NoiseError);
});

function sha256(b: Buffer): string {
  return crypto.createHash("sha256").update(b).digest("hex");
}

// Sizes the vectors lean on, so a change to either is seen here first.
test("the stand-in key sizes are HQC-256's", () => {
  assert.equal(hex(VECTORS.opening[0].serverHqcPublicHex).length, HQC_PUBLIC_KEY_BYTES);
  assert.equal(hex(VECTORS.opening[0].kemCiphertextHex).length, HQC_CIPHERTEXT_BYTES);
});
