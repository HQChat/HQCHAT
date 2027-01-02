// The Node addon against the shared vectors, Node's own crypto, and the TS
// hqn/1 initiator (services/server/test/reference/protocol/noise.ts) driving the Rust
// gateway. Run from services/server after core/hqchat-node/build.sh:
//
//   node --import tsx --test ../../core/hqchat-node/test/*.test.ts

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { originOf, signInProof } from "../../../services/server/test/reference/protocol/auth-proof";
import { peerIdOfRecordFields } from "../../../services/server/test/reference/protocol/identity";
import { FrameReader, HqnInitiator, type Kem, x25519KeyPair } from "../../../services/server/test/reference/protocol/noise";
import { buildSchedule, root, seededChain } from "../../../services/server/test/reference/protocol/prekey-schedule";

const require = createRequire(__filename);
const core = require("../hqchat_node.node");
const helpers = path.join(__dirname, "..", "..", "..", "services", "server", "test", "helpers");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("HQC matches the shipped known answers", () => {
  const { pk, sk } = core.hqcKeypairFromSeed(Buffer.from(Array.from({ length: 32 }, (_, i) => i)));
  assert.equal(sha(pk), "4c8522217455b64e743e8a61436869dc1e4d8f971dd22e01d777425896449882");
  assert.equal(sha(sk), "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd");
  const ct = Buffer.alloc(14421);
  for (let i = 0; i < ct.length; i++) ct[i] = (i * 7 + 13) & 0xff;
  assert.equal(sha(core.hqcDecapsulate(sk, ct)), "f9e54acd0ff589ca7ed4d12583e4ae0f984471a6e6e78891dfccb7bd2346f51e");
  const e = core.hqcEncapsulate(pk);
  assert.ok(core.hqcDecapsulate(sk, e.ct).equals(e.ss));
  assert.throws(() => core.hqcEncapsulate(Buffer.alloc(10)), /7237/);
});

test("a sign-in challenge's proof is the TS reference's, bound to its origin", () => {
  const { pk, sk } = core.hqcKeypairFromSeed(randomBytes(32));
  const origin = core.originOf("https://api.hqchat.test/auth/init");
  assert.equal(origin, originOf("https://api.hqchat.test/auth/init"));
  const { ct, proof } = core.authChallenge(pk, origin);
  const ss = core.hqcDecapsulate(sk, ct);
  assert.ok(proof.equals(signInProof(ss, origin, pk, ct)));
  assert.ok(!proof.equals(signInProof(ss, "https://elsewhere.test", pk, ct)), "another origin, another proof");
  assert.equal(core.authProofMatches(proof, proof), true);
  assert.equal(core.authProofMatches(proof, Buffer.alloc(32)), false);
  assert.equal(core.authProofMatches(proof, proof.subarray(1)), false);
});

test("ids and topics match identity-vectors.json", () => {
  const v = JSON.parse(fs.readFileSync(path.join(helpers, "identity-vectors.json"), "utf8"));
  for (const k of v.keys) {
    assert.equal(core.peerId(k.publicKeyHex), k.id, k.label);
    assert.equal(core.keyMatchesId(k.publicKeyHex, k.id), true);
    assert.equal(core.isPeerId(k.id), true);
  }
  assert.equal(core.isPeerId("ABC"), false);
  const t = "8".repeat(64);
  assert.equal(core.conversationTopic(t), `cv/${t}`);
  assert.equal(core.handshakeTopic(t), `hs/${t}`);
  assert.throws(() => core.conversationTopic("x"));
});

test("CONNECT proofs from mqtt-proof-vectors.json parse and verify, and nothing else does", () => {
  const v = JSON.parse(fs.readFileSync(path.join(helpers, "mqtt-proof-vectors.json"), "utf8"));
  for (const c of v.cases) {
    const p = core.parseConnectProof(c.connectField);
    assert.ok(p, c.label);
    assert.equal(p.keyId, c.keyId);
    assert.equal(p.ts, c.ts);
    assert.equal(core.verifyConnectProof(Buffer.from(c.publicKeyHex, "hex"), c.clientid, p), true, c.label);
    assert.equal(core.verifyConnectProof(Buffer.from(c.publicKeyHex, "hex"), "0".repeat(64), p), false);
  }
  assert.equal(core.parseConnectProof("v2.x"), null);
  assert.equal(core.isFreshTimestamp(1000, 1060), true);
  assert.equal(core.isFreshTimestamp(1000, 1061), false);
});

test("the Rust gateway completes a handshake with the TS initiator", async () => {
  const key = { keyId: 1, x25519: randomBytes(32), hqcSeed: randomBytes(32) };
  const pair = new core.GatewayKeyPair(key);
  const pub = pair.publicKey();
  const kem: Kem = {
    encapsulate: (pk) => core.hqcEncapsulate(pk),
    decapsulate: (s, ct) => core.hqcDecapsulate(s, ct),
  };
  const client = new HqnInitiator({ keyId: 1, x25519: pub.x25519, hqc: pub.hqc }, { kem, ephemeral: x25519KeyPair() });
  const connect = Buffer.from("MQTT CONNECT bytes");
  const msg1 = client.writeMessage1(connect);
  assert.equal(msg1.length, core.hqnMsg1Length(connect.length));

  const gw = new core.HqnGatewayHandshake(pair);
  assert.ok(core.HqnGatewayHandshake.ephemeralOf(msg1).equals(msg1.subarray(0, 32)));
  const ct = gw.openMessage1(msg1);
  // Off the event loop, with the secret kept in Rust.
  assert.ok(gw.finishMessage1(await pair.decapsulate(ct)).equals(connect));
  const m2 = gw.writeMessage2(Buffer.alloc(0));
  const msg2 = m2.takeMessage();
  const gt = m2.takeTransport();
  const { transport: ct2 } = client.readMessage2(msg2);
  assert.ok(gt.handshakeHash.equals(ct2.handshakeHash), "both ends agree on the channel binding");

  // Both directions of the transport.
  const up = ct2.send.encryptWithAd(Buffer.alloc(0), Buffer.from("PUBLISH"));
  assert.equal(gt.open(core.hqnFrame(up)).toString(), "PUBLISH");
  const reader = new FrameReader();
  reader.push(gt.seal(Buffer.from("CONNACK")));
  assert.equal(ct2.recv.decryptWithAd(Buffer.alloc(0), reader.next()!).toString(), "CONNACK");
  assert.throws(() => gt.open(core.hqnFrame(Buffer.alloc(40))), "a forged frame closes the connection");
});

test("random bytes fail the gateway's first phase", () => {
  const gw = new core.HqnGatewayHandshake(
    new core.GatewayKeyPair({ keyId: 1, x25519: randomBytes(32), hqcSeed: randomBytes(32) }),
  );
  assert.throws(() => gw.openMessage1(randomBytes(core.hqnMsg1Length(10))));
});

test("the Engine keeps an identity on disk and starts by signing in", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-node-"));
  try {
    const opts = { serverUrl: "https://hqchat.test", profileId: "bot", dir };
    const e = new core.Engine(opts);
    assert.equal(e.deviceKey, null);
    assert.deepEqual(e.createIdentity(1_790_000_000_000).map((x: { kind: string }) => x.kind), ["tierChanged"]);
    const deviceKey: Buffer = e.deviceKey;
    assert.equal(deviceKey.length, 32);
    const first = e.start(1_790_000_000_000, "wired");
    const http = first.find((x: { kind: string }) => x.kind === "http");
    assert.equal(http.path, "/auth/init");
    assert.equal(JSON.parse(http.body.toString()).pk.length, 7237 * 2);

    const again = new core.Engine({ ...opts, deviceKey });
    assert.deepEqual(again.unlock(0).map((x: { kind: string }) => x.kind), ["friendsChanged"]);
    assert.deepEqual(again.history("a".repeat(64), null, 10), []);
    assert.throws(() => new core.Engine({ ...opts, deviceKey: randomBytes(32) }).unlock(0), "another device key");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the Engine creates a group, writes to it and reads it back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-node-"));
  try {
    const now = 1_790_000_000_000;
    const e = new core.Engine({ serverUrl: "https://hqchat.test", profileId: "bot", dir });
    e.createIdentity(now);
    const me: string = e.myId();
    const gid = "c".repeat(64);
    assert.deepEqual(e.groups(), []);
    assert.deepEqual(e.groupInvites(), []);
    assert.deepEqual(e.groupHistory(gid, null, 10), []);
    assert.throws(() => e.sendGroupText(gid, "hi", now));
    assert.throws(() => e.sendGroupText("nope", "hi", now));
    assert.throws(() => e.leaveGroup(gid, now));
    assert.throws(() => e.inviteToGroup(gid, "a".repeat(64)));

    const asked = e.createGroup("Friends").find((x: { kind: string }) => x.kind === "http");
    assert.equal(asked.path, "/groups/create");
    const answer = {
      group: { id: gid, version: 1, admin: me, members: [{ id: me, mailbox_id: "d".repeat(64) }], invited: [] },
    };
    const created = e.onHttp(asked.req, 200, Buffer.from(JSON.stringify(answer)), now);
    assert.ok(created.some((x: { kind: string }) => x.kind === "groupsChanged"));
    assert.ok(created.some((x: { kind: string; action: string }) => x.kind === "actionDone" && x.action === "groupCreate"));

    const [group] = e.groups();
    assert.equal(group.id, gid);
    assert.equal(group.name, "Friends");
    assert.equal(group.admin, me);
    assert.deepEqual(
      group.members.map((m: { id: string; me: boolean }) => [m.id, m.me]),
      [[me, true]],
    );
    assert.equal(group.left, false);
    assert.equal(group.members[0].blocked, false);

    // A report from a group names the group; a member cannot report themselves.
    const refused = e.report(me, "spam", null, false, null, gid);
    assert.deepEqual(
      refused.map((x: { kind: string; action?: string; code?: string }) => [x.kind, x.action, x.code]),
      [
        ["actionStarted", "report", undefined],
        ["actionFailed", "report", "NOT_REPORTABLE"],
      ],
    );
    // The refusal carries the number the command was given.
    assert.ok(refused[0].ask > 0);
    assert.equal(refused[1].ask, refused[0].ask);
    const filed = e.report("ab".repeat(32), "spam", null, false, null, gid).find((x: { kind: string }) => x.kind === "http");
    assert.equal(filed.path, "/report");
    assert.deepEqual(JSON.parse(filed.body.toString()), { group: gid, peer: "ab".repeat(32), category: "spam" });

    const sent = e.sendGroupText(gid, "hello", now).find((x: { kind: string }) => x.kind === "messageAdded");
    assert.equal(sent.message.group, gid);
    assert.equal(sent.message.peer, me);
    assert.equal(sent.message.text, "hello");
    assert.equal(sent.message.recipients, 0);
    const history = e.groupHistory(gid, null, 10);
    assert.deepEqual(
      history.map((m: { msgId: string; group: string }) => [m.msgId, m.group]),
      [[sent.message.msgId, gid]],
    );
    e.markGroupRead(gid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a seed's v3 id and prekey leaves are the TS reference schedule's", () => {
  const seed = randomBytes(32);
  const epoch = 1_789_603_200;
  // Built in TS end to end, HQC aside: the chain, every leaf, the tree.
  const levels = buildSchedule(seededChain(seed), (s) => core.hqcKeypairFromSeed(s));
  const pk = core.hqcKeypairFromSeed(seed).pk;
  assert.equal(core.seededPeerId(seed, epoch), peerIdOfRecordFields(pk, root(levels), epoch));
  assert.ok(core.prekeyLeaves(seededChain(seed)).equals(Buffer.concat(levels[0]!)), "the leaves, in order");
  assert.throws(() => core.seededPeerId(seed, epoch + 1), "an epoch off a week boundary");
  assert.throws(() => core.prekeyLeaves(Buffer.alloc(31)), /32 bytes/);
});

test("v3 identity records hash to the ids the shared vectors pin, or are refused", () => {
  const v = JSON.parse(fs.readFileSync(path.join(helpers, "identity-vectors.json"), "utf8"));
  for (const r of v.records) {
    assert.equal(core.peerIdOfRecord(r.publicKey, r.prekeyRoot, r.epoch), r.id, r.label);
    if (r.id) assert.equal(core.recordMatchesId(r.publicKey, r.prekeyRoot, r.epoch, r.id), true, r.label);
  }
  const r = v.records[0];
  assert.equal(core.peerIdOfRecord(r.publicKey.slice(2), r.prekeyRoot, r.epoch), null, "short key");
  assert.equal(core.peerIdOfRecord(r.publicKey, r.prekeyRoot, -604800), null, "negative epoch");
  assert.equal(core.recordMatchesId(r.publicKey, r.prekeyRoot, r.epoch + 604800, r.id), false);
});

test("a prekey proof verifies against the schedule vector's root, and nothing else does", () => {
  const s = JSON.parse(fs.readFileSync(path.join(helpers, "prekey-schedule-vectors.json"), "utf8")).schedule;
  // mtPk_5, rebuilt by stepping the chain five times through the reference.
  const { chainKey, chainStep } = require("../../../services/server/test/reference/protocol/prekey-schedule");
  let c: Buffer = Buffer.from(s.c0, "hex");
  for (let i = 0; i < 5; i++) c = chainStep(c);
  const pk = core.hqcKeypairFromSeed(chainKey(c)).pk.toString("hex");
  assert.equal(core.prekeyProofMatches(5, pk, s.path5, s.root), true);
  assert.equal(core.prekeyProofMatches(4, pk, s.path5, s.root), false, "shifted index");
  assert.equal(core.prekeyProofMatches(512, pk, s.path5, s.root), false, "past the schedule");
  assert.equal(core.prekeyProofMatches(5, pk, s.path5.slice(1), s.root), false, "short path");
  assert.equal(core.prekeyProofMatches(5, pk, [...s.path5.slice(1), "zz"], s.root), false, "bad hex");
  assert.equal(core.prekeyProofMatches(5, pk.slice(2), s.path5, s.root), false, "short key");
});

test("prekeyPeriod counts weeks from the epoch inside the schedule", () => {
  const epoch = 2940 * 604800;
  assert.equal(core.prekeyPeriod(epoch, epoch - 1), null);
  assert.equal(core.prekeyPeriod(epoch, epoch), 0);
  assert.equal(core.prekeyPeriod(epoch, epoch + 3 * 604800 + 5), 3);
  assert.equal(core.prekeyPeriod(epoch, epoch + 512 * 604800), null);
  assert.equal(core.PROTOCOL_REVISION, "hqchat-3");
});
