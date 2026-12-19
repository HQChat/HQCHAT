// Regenerates test/helpers/envelope-v4-vectors.json.
//
//   npx tsx test/reference/vectors/gen-envelope-v4-vectors.ts > test/helpers/envelope-v4-vectors.json
//
// Same job as gen-envelope-vectors.ts, and for the same reason: the AAD is the
// one place where a single byte of difference between the Swift client and the
// TS bot means nothing decrypts, and it fails as a tag mismatch — which looks
// exactly like a wrong key.
//
// The header IS the frame prefix,
// so `aadHex` below is always a prefix of `frameHex`, and the vector asserts
// that too. There is no second construction to drift.

import * as crypto from "node:crypto";
import { encodeFrame, type Frame, frameHeader } from "../protocol/envelope";
import { peerIdOfRecordFields } from "../protocol/identity";

/** HQC-256 sizes (test/reference/protocol/hqc.ts). */
const PUBLIC_KEY_BYTES = 7237;
const CIPHERTEXT_BYTES = 14421;

/** Deterministic bytes of an exact length, from a label. */
function bytes(label: string, length: number): Buffer {
  const out: Buffer[] = [];
  let block = crypto.createHash("sha256").update(label, "utf8").digest();
  let total = 0;
  while (total < length) {
    out.push(block);
    total += block.length;
    block = crypto.createHash("sha256").update(block).digest();
  }
  return Buffer.concat(out).subarray(0, length);
}

/** 2026-05-07, the known-answer schedule's epoch (prekey-schedule-vectors.json). */
const EPOCH = 1_778_112_000;
const SENDER_PK = bytes("hqchat/v3-vector/sender", PUBLIC_KEY_BYTES);
const SENDER_ROOT = bytes("hqchat/v4-vector/sender-root", 32);
const SENDER = peerIdOfRecordFields(SENDER_PK, SENDER_ROOT, EPOCH);
const RECIPIENT_PK = bytes("hqchat/v3-vector/recipient", PUBLIC_KEY_BYTES);
const RECIPIENT = peerIdOfRecordFields(RECIPIENT_PK, bytes("hqchat/v4-vector/recipient-root", 32), EPOCH);

const base = {
  v: 4 as const,
  t: "msg" as const,
  sender: SENDER,
  to: RECIPIENT,
  msgId: "01HQZX9K2M4N6P8R",
  cid: "0123456789abcdef0123456789abcdef",
  n: 7,
  pn: 3,
  payload: Buffer.from("ciphertext-goes-here", "utf8"),
};

const msg: Frame = base;

const stepping: Frame = {
  ...base,
  msgId: "01HQZX9K2M4N6P8S",
  n: 0,
  pn: 12,
  rk: bytes("hqchat/v3-vector/rk", PUBLIC_KEY_BYTES),
  kemCt: bytes("hqchat/v3-vector/kemCt", CIPHERTEXT_BYTES),
};

/** An init advertises `rk` and carries no `kemCt`, and carries the sender's
 *  identity record and the responder's prekey period. */
const init: Frame = {
  ...base,
  t: "init",
  msgId: "01HQZX9K2M4N6P8T",
  n: 0,
  pn: 0,
  rk: bytes("hqchat/v3-vector/init-rk", PUBLIC_KEY_BYTES),
  senderPk: SENDER_PK,
  senderPrekeyRoot: SENDER_ROOT,
  senderEpoch: EPOCH,
  ctId: bytes("hqchat/v3-vector/ctId", CIPHERTEXT_BYTES),
  ctMt: bytes("hqchat/v3-vector/ctMt", CIPHERTEXT_BYTES),
  mtIndex: 30,
  ctOt: bytes("hqchat/v3-vector/ctOt", CIPHERTEXT_BYTES),
  otId: 3,
};

/** The exhausted-pool path: no one-time prekey was available. */
const initNoOneTime: Frame = { ...init, msgId: "01HQZX9K2M4N6P8U" };
delete (initNoOneTime as Partial<Frame>).ctOt;
delete (initNoOneTime as Partial<Frame>).otId;

/** A msgId that is multi-byte but well inside the 128-BYTE bound. */
const unicode: Frame = { ...base, msgId: "id-café-🔒", n: 1, pn: 0 };

/** A receipt is laid out as a msg; its msgId names the acknowledged message. */
const receipt: Frame = { ...base, t: "receipt", msgId: "01HQZX9K2M4N6P8V", n: 8 };

const cases = { msg, stepping, init, initNoOneTime, unicode, receipt };

console.log(
  JSON.stringify(
    {
      _comment:
        "The v4 wire format: length-prefixed binary, with the canonical header as " +
        "the frame's own prefix. Asserted by services/server/test/unit/envelope-v4.test.ts " +
        "and core/hqchat-protocol/tests/envelope_vectors.rs, which read this file. `frameHex` " +
        "is the complete frame; `aadHex` is the header, and it is always a prefix of " +
        "`frameHex`, so there is no second canonical encoding to drift.",
      version: 4,
      cases: Object.fromEntries(
        Object.entries(cases).map(([name, env]) => {
          const frame = encodeFrame(env);
          const aad = frameHeader(env);
          // The encoder refuses anything it could not read back, so a null here is
          // a bug in this generator rather than an edge case to tolerate.
          if (!frame || !aad) throw new Error(`${name}: the encoder refused a vector case`);
          if (!frame.subarray(0, aad.length).equals(aad)) {
            throw new Error(`${name}: the AAD is not a prefix of the frame`);
          }
          return [
            name,
            {
              frameHex: frame.toString("hex"),
              frameBytes: frame.length,
              aadHex: aad.toString("hex"),
              aadBytes: aad.length,
              // The decoded fields, so a reader can see what the bytes mean without
              // parsing them by hand.
              fields: {
                t: env.t,
                sender: env.sender,
                to: env.to,
                msgId: env.msgId,
                cid: env.cid,
                n: env.n,
                pn: env.pn,
                ...(env.otId !== undefined ? { otId: env.otId } : {}),
                ...(env.mtIndex !== undefined ? { mtIndex: env.mtIndex, senderEpoch: env.senderEpoch } : {}),
                payloadUtf8: env.payload.toString("utf8"),
              },
            },
          ];
        }),
      ),
    },
    null,
    2,
  ),
);
