// Regenerates test/helpers/hide-vectors.json.
//
//   npx tsx test/reference/vectors/gen-hide-vectors.ts > test/helpers/hide-vectors.json
//
// hqh/1 framing (test/reference/protocol/hide.ts) is implemented twice: here,
// and in core/hqchat-protocol/src/hide.rs for the apps and the gateway. Both
// suites READ this file: test/unit/hide.test.ts and
// core/hqchat-protocol/tests/hide_vectors.rs.
//
// Every random input is pinned, as in gen-noise-hqn-vectors.ts: both
// ephemerals, the server's static X25519 key, the KEM's (ciphertext, shared
// secret) pair, the session id and every tail. The opening request is about
// 15 kB, so it is pinned by hash; everything else is pinned in full.

import * as crypto from "node:crypto";
import {
  encodeRecords,
  type HideRecord,
  HideSession,
  HQH_PROLOGUE_LABEL,
  HQH_VERSION,
  MIN_CHUNK_LEN,
  OPENING_ANSWER_HEAD,
  openingAnswer,
  openingPayload,
  openingRequest,
  REPLAY_WINDOW,
} from "../protocol/hide";
import {
  HQC_CIPHERTEXT_BYTES,
  HQC_PUBLIC_KEY_BYTES,
  HQC_SECRET_KEY_BYTES,
  HQN_PROTOCOL_NAME,
  HqnInitiator,
  HqnResponder,
  type Kem,
  x25519KeyPair,
} from "../protocol/noise";

function bytes(label: string, n: number): Buffer {
  const out: Buffer[] = [];
  let block = crypto.createHash("sha256").update(label, "utf8").digest();
  while (Buffer.concat(out).length < n) {
    out.push(block);
    block = crypto.createHash("sha256").update(block).digest();
  }
  return Buffer.concat(out).subarray(0, n);
}

/** Records as the file writes them: 64-bit fields are decimal strings. */
function written(records: HideRecord[]) {
  return records.map((r) => {
    switch (r.type) {
      case "ack":
        return { type: r.type, received: r.received.toString() };
      case "data":
        return { type: r.type, offset: r.offset.toString(), bytesHex: r.bytes.toString("hex") };
      case "lost":
        return { type: r.type, request: r.request.toString() };
      default:
        return r;
    }
  });
}

interface Spec {
  label: string;
  keyId: number;
  want: number;
  connect: Buffer;
  requestSize: number;
  answer: HideRecord[];
  up: Array<{ records: HideRecord[]; room: number }>;
  down: Array<{ records: HideRecord[]; room: number }>;
}

const connack = Buffer.from([0x20, 0x02, 0x00, 0x00]);

const specs: Spec[] = [
  {
    label: "a CONNECT-sized opening, a CONNACK in its answer, then both directions",
    keyId: 1,
    want: 512,
    connect: bytes("hide/connect/0", 180),
    requestSize: 15_360,
    answer: [
      { type: "ack", received: 0n },
      { type: "data", offset: 0n, bytes: connack },
    ],
    up: [
      {
        records: [
          { type: "ack", received: 4n },
          { type: "answer", want: 1024, hold: 0 },
          { type: "data", offset: 0n, bytes: bytes("hide/up/0", 97) },
        ],
        room: 400,
      },
      {
        records: [
          { type: "ack", received: 4n },
          { type: "answer", want: 300, hold: 25 },
          { type: "lost", request: 0n },
          { type: "data", offset: 97n, bytes: Buffer.alloc(0) },
        ],
        room: 256,
      },
      { records: [{ type: "close", reason: 1 }], room: MIN_CHUNK_LEN + 2 },
    ],
    down: [
      {
        records: [
          { type: "ack", received: 97n },
          { type: "data", offset: 4n, bytes: bytes("hide/down/0", 300) },
          { type: "data", offset: 304n, bytes: bytes("hide/down/1", 33) },
        ],
        room: 1024,
      },
      { records: [], room: MIN_CHUNK_LEN },
      { records: [{ type: "ack", received: (1n << 64n) - 1n }], room: MIN_CHUNK_LEN + 10 },
    ],
  },
  {
    label: "a second server key id, an empty CONNECT and the smallest answer",
    keyId: 2,
    want: OPENING_ANSWER_HEAD + MIN_CHUNK_LEN + 9,
    connect: Buffer.alloc(0),
    requestSize: 14_493,
    answer: [{ type: "ack", received: 0n }],
    up: [{ records: [{ type: "ack", received: 0n }], room: 64 }],
    down: [{ records: [{ type: "ack", received: 0n }], room: 64 }],
  },
];

function run(s: Spec, i: number) {
  const serverStaticPriv = bytes(`hide/server-static/${s.keyId}`, 32);
  const serverHqcPublic = bytes(`hide/server-hqc/${s.keyId}`, HQC_PUBLIC_KEY_BYTES);
  const clientEphemeralPriv = bytes(`hide/client-e/${i}`, 32);
  const serverEphemeralPriv = bytes(`hide/server-e/${i}`, 32);
  const kemCiphertext = bytes(`hide/kem-ct/${i}`, HQC_CIPHERTEXT_BYTES);
  const kemSharedSecret = bytes(`hide/kem-ss/${i}`, 32);
  const sessionId = bytes(`hide/session/${i}`, 16);
  const kem: Kem = {
    encapsulate: () => ({ ct: kemCiphertext, ss: kemSharedSecret }),
    decapsulate: () => kemSharedSecret,
  };
  const staticKp = x25519KeyPair(serverStaticPriv);
  const carrier = { label: HQH_PROLOGUE_LABEL, version: HQH_VERSION };
  const initiator = new HqnInitiator(
    { keyId: s.keyId, x25519: staticKp.pub, hqc: serverHqcPublic },
    { kem, ephemeral: x25519KeyPair(clientEphemeralPriv), ...carrier },
  );
  const payload1 = openingPayload(s.want, s.connect);
  const msg1 = initiator.writeMessage1(payload1);
  const requestTail = bytes(`hide/request-tail/${i}`, s.requestSize - 4 - msg1.length);
  const request = openingRequest(s.keyId, msg1, s.requestSize, requestTail);
  const responder = new HqnResponder(
    { keyId: s.keyId, x25519: staticKp, hqc: { pk: serverHqcPublic, sk: Buffer.alloc(HQC_SECRET_KEY_BYTES) } },
    { kem, ...carrier },
  );
  responder.readMessage1(msg1);
  const { message: msg2, transport: down } = responder.writeMessage2(sessionId, x25519KeyPair(serverEphemeralPriv));
  const { transport: up } = initiator.readMessage2(msg2);
  const client = new HideSession(up.send, up.recv, sessionId);
  const gateway = new HideSession(down.send, down.recv, sessionId);
  const answerArea = gateway.seal(s.answer, s.want - OPENING_ANSWER_HEAD);
  const seal = (from: HideSession, list: Spec["up"]) =>
    list.map((v) => {
      const sealed = from.seal(v.records, v.room);
      return {
        records: written(v.records),
        room: v.room,
        n: sealed.n.toString(),
        areaHex: sealed.bytes.toString("hex"),
      };
    });
  return {
    file: {
      label: s.label,
      keyId: s.keyId,
      serverStaticPrivHex: serverStaticPriv.toString("hex"),
      serverHqcPublicHex: serverHqcPublic.toString("hex"),
      clientEphemeralPrivHex: clientEphemeralPriv.toString("hex"),
      serverEphemeralPrivHex: serverEphemeralPriv.toString("hex"),
      kemCiphertextHex: kemCiphertext.toString("hex"),
      kemSharedSecretHex: kemSharedSecret.toString("hex"),
      sessionIdHex: sessionId.toString("hex"),
      want: s.want,
      connectHex: s.connect.toString("hex"),
      payload1Hex: payload1.toString("hex"),
      msg1Length: msg1.length,
      requestSize: s.requestSize,
      requestTailHex: requestTail.toString("hex"),
      requestSha256: crypto.createHash("sha256").update(request).digest("hex"),
      msg2Hex: msg2.toString("hex"),
      handshakeHashHex: up.handshakeHash.toString("hex"),
      answer: { records: written(s.answer) },
      answerHex: openingAnswer(msg2, answerArea.bytes).toString("hex"),
      up: seal(client, s.up),
      down: seal(gateway, s.down),
    },
    // A second pair of sessions on the same keys, with nothing sealed yet.
    fresh: () => new HideSession(up.send, up.recv, sessionId),
  };
}

const opened = specs.map(run);
const first = opened[0] as ReturnType<typeof run>;

// --- Records --------------------------------------------------------------------

const ack: HideRecord = { type: "ack", received: 1234n };
const lost: HideRecord = { type: "lost", request: 9n };
const every: HideRecord[] = [
  ack,
  { type: "data", offset: 5n, bytes: Buffer.from("stream bytes") },
  { type: "answer", want: 70_000, hold: 60 },
  lost,
  { type: "close", reason: 3 },
];
const everyBytes = encodeRecords(every);

const records = [
  {
    label: "every record this version knows",
    plaintextHex: everyBytes.toString("hex"),
    records: written(every),
    exact: true,
  },
  { label: "an empty chunk", plaintextHex: "", records: [], exact: true },
  {
    label: "filler ends the chunk, whatever its bytes are",
    plaintextHex: Buffer.concat([encodeRecords([ack]), Buffer.from([0]), everyBytes]).toString("hex"),
    records: written([ack]),
  },
  { label: "a chunk that is only filler", plaintextHex: "000102", records: [] },
  {
    label: "a type this version does not know ends the chunk",
    plaintextHex: Buffer.concat([encodeRecords([lost]), Buffer.from([0x06]), everyBytes]).toString("hex"),
    records: written([lost]),
  },
  { label: "an ack cut short", plaintextHex: "0100000000000000", error: true },
  { label: "a data record whose length runs past the chunk", plaintextHex: "0200000000000000000003aabb", error: true },
  { label: "a data record with no length", plaintextHex: "020000000000000000", error: true },
  { label: "an answer with no hold", plaintextHex: "0300000400", error: true },
  { label: "a lost with no request", plaintextHex: "04", error: true },
  { label: "a close with no reason", plaintextHex: "01090000000000000005", error: true },
];

// --- The replay window ----------------------------------------------------------

const W = REPLAY_WINDOW;
const top = (1n << 64n) - 2n;
const replay = [
  {
    label: "in order, then each one again",
    steps: [
      [0n, true],
      [1n, true],
      [2n, true],
      [0n, false],
      [1n, false],
      [2n, false],
    ],
  },
  {
    label: "out of order inside the window",
    steps: [
      [5n, true],
      [3n, true],
      [4n, true],
      [3n, false],
      [0n, true],
      [0n, false],
      [5n, false],
    ],
  },
  {
    label: "the window's lower edge",
    steps: [
      [W + 10n, true],
      [11n, true],
      [10n, false],
      [0n, false],
      [11n, false],
      [W + 9n, true],
    ],
  },
  {
    label: "a number is remembered until the window passes it",
    steps: [
      [7n, true],
      [W + 6n, true],
      [7n, false],
      [W + 7n, true],
      [7n, false],
      [W + 7n, false],
      [8n, true],
    ],
  },
  {
    label: "a number that fell out of the window leaves nothing behind for the one that takes its place",
    steps: [
      [5n, true],
      [W + 6n, true],
      [W + 5n, true],
      [W + 5n, false],
      [5n, false],
    ],
  },
  {
    label: "a jump of more than a window forgets everything below",
    steps: [
      [1n, true],
      [2n, true],
      [3n * W + 1n, true],
      [2n * W + 2n, true],
      [2n * W + 1n, false],
      [1n, false],
      [3n * W + 1n, false],
    ],
  },
  {
    label: "the largest numbers",
    steps: [
      [top, true],
      [top, false],
      [top - 1n, true],
      [top - W, false],
      [top - W + 1n, true],
    ],
  },
].map((c) => ({
  label: c.label,
  steps: (c.steps as Array<[bigint, boolean]>).map(([n, fresh]) => ({ n: n.toString(), fresh })),
}));

// --- Reading a body ---------------------------------------------------------------

/** Chunks the first opening's client seals, numbered as the test names them. */
function chunks(numbers: bigint[]): Map<bigint, Buffer> {
  const client = first.fresh();
  const out = new Map<bigint, Buffer>();
  for (const n of numbers) {
    client.__setNextForTesting(n);
    out.set(n, client.seal([{ type: "ack", received: n }], 40).bytes);
  }
  return out;
}

const c = chunks([0n, 1n, 2n, 3n, 9n, W + 8n, W + 9n]);
const at = (n: bigint) => c.get(n) as Buffer;
const garbage = bytes("hide/garbage", 64);
const step = (area: Buffer, opens: bigint[]) => ({ areaHex: area.toString("hex"), opens: opens.map(String) });
const cut = at(2n).subarray(0, at(2n).length - 1);
const overlong = Buffer.from(at(2n));
overlong.writeUIntBE(overlong.readUIntBE(8, 3) + 1, 8, 3);
const flipped = Buffer.from(at(2n));
flipped.writeUInt8(flipped.readUInt8(flipped.length - 1) ^ 1, flipped.length - 1);

const reading = [
  {
    label: "several chunks in one body, in any order, then tail",
    steps: [step(Buffer.concat([at(1n), at(0n), at(3n), garbage]), [1n, 0n, 3n])],
  },
  {
    label: "a body too short to hold a chunk is all tail",
    steps: [step(Buffer.alloc(0), []), step(garbage.subarray(0, MIN_CHUNK_LEN - 1), []), step(garbage, [])],
  },
  {
    label: "reading stops at a chunk that does not open, and what follows is not read",
    steps: [step(Buffer.concat([at(0n), flipped, at(1n)]), [0n]), step(at(1n), [1n]), step(at(2n), [2n])],
  },
  {
    label: "reading stops at a length that runs past the body",
    steps: [
      step(Buffer.concat([at(0n), cut]), [0n]),
      step(Buffer.concat([at(1n), overlong]), [1n]),
      step(at(2n), [2n]),
    ],
  },
  {
    label: "a chunk seen before stops the reading, in the same body or a later one",
    steps: [
      step(Buffer.concat([at(0n), at(0n), at(1n)]), [0n]),
      step(Buffer.concat([at(1n), at(2n)]), [1n, 2n]),
      step(Buffer.concat([at(2n), at(3n)]), []),
      step(at(3n), [3n]),
    ],
  },
  {
    label: "a chunk below the window does not open, one inside it does",
    steps: [
      step(at(W + 8n), [W + 8n]),
      step(at(9n), [9n]),
      step(at(W + 9n), [W + 9n]),
      step(at(9n), []),
      step(at(3n), []),
    ],
  },
];

process.stdout.write(
  `${JSON.stringify(
    {
      _comment:
        "hqh/1 framing (test/reference/protocol/hide.ts, docs/architecture/hide-transport.md). Every random input " +
        "is pinned. 64-bit fields are decimal strings. Asserted by services/server/test/unit/hide.test.ts and " +
        "core/hqchat-protocol/tests/hide_vectors.rs, both of which READ this file. Regenerate with " +
        "test/reference/vectors/gen-hide-vectors.ts.",
      version: 1,
      protocolName: HQN_PROTOCOL_NAME,
      prologueLabel: HQH_PROLOGUE_LABEL,
      hqhVersion: HQH_VERSION,
      opening: opened.map((o) => o.file),
      records,
      replay,
      reading,
    },
    null,
    2,
  )}\n`,
);
