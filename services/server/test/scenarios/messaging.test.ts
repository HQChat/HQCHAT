import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { ApiError, identityFromSeed, newSeed } from "../reference/client";
import { encodeFrame } from "../reference/protocol/envelope";
import { peerId, recordMatchesId } from "../reference/protocol/identity";
import { inboxTopic } from "../reference/protocol/topics";
import { friends, pause, signedUp, stackUp } from "./stack";

test("a first message opens the session through the handshake challenge, both ways", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const sent = await a.send(b.id, "first contact");
  assert.equal(sent.t, "init");
  assert.deepEqual(await b.next(a.id), { from: a.id, text: "first contact", msgId: sent.msgId });
  await b.send(a.id, "received");
  assert.equal((await a.next(b.id)).text, "received");
});

test("a burst sent before the peer replies arrives in full and in order", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  for (const text of ["hi", "you there?", "it is about tomorrow"]) await a.send(b.id, text);
  const got = [];
  for (let i = 0; i < 3; i++) got.push((await b.next(a.id)).text);
  assert.deepEqual(got, ["hi", "you there?", "it is about tomorrow"]);
});

test("a message sent while the peer is offline is delivered when it reconnects", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  await b.close();
  await a.send(b.id, "sent while you were away");
  await b.auth.renew();
  await b.connect();
  assert.equal((await b.next(a.id)).text, "sent while you were away");
});

test("a conversation ratchets and stays in sync across many turns", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  await a.send(b.id, "turn 0");
  assert.equal((await b.next(a.id)).text, "turn 0");
  for (let i = 1; i <= 6; i++) {
    await b.send(a.id, `b${i}`);
    assert.equal((await a.next(b.id)).text, `b${i}`);
    await a.send(b.id, `a${i}`);
    assert.equal((await b.next(a.id)).text, `a${i}`);
  }
});

test("messages delivered out of order still decrypt", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  await a.send(b.id, "opener");
  await b.next(a.id);
  await b.send(a.id, "ack");
  await a.next(b.id);
  const sealed = [];
  for (let i = 0; i < 3; i++) sealed.push(await a.conversations.seal(b.id, `ooo-${i}`));
  for (const s of sealed) assert.equal(s.frame.t, "msg");
  for (const s of sealed.reverse()) assert.ok(await a.publish(s.outbound.topic, s.outbound.payload));
  const seen = new Set<string>();
  for (let i = 0; i < 3; i++) seen.add((await b.next(a.id)).text);
  assert.deepEqual([...seen].sort(), ["ooo-0", "ooo-1", "ooo-2"]);
});

test("a rewritten header does not decrypt and leaves the session usable", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  await a.send(b.id, "establish");
  await b.next(a.id);
  await b.send(a.id, "ack");
  await a.next(b.id);
  const { frame, outbound } = await a.conversations.seal(b.id, "tamper me");
  const tampered = encodeFrame({ ...frame, n: frame.n + 1 })!;
  const drops = b.drops.length;
  await a.publish(outbound.topic, tampered);
  await pause(1500);
  assert.match(b.drops.slice(drops).join("; "), /did not authenticate/);
  await a.publish(outbound.topic, outbound.payload);
  assert.equal((await b.next(a.id)).text, "tamper me");
});

test("an init whose sender key does not hash to its sender is refused, the genuine one opens", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const { frame, outbound } = await a.conversations.seal(b.id, "first contact");
  const impostor = identityFromSeed(newSeed());
  assert.equal(encodeFrame({ ...frame, senderPk: impostor.pk }), null, "the encoder refuses the forgery");
  const forged = Buffer.from(outbound.payload);
  impostor.pk.copy(forged, outbound.payload.indexOf(frame.senderPk!));
  const drops = b.drops.length;
  await a.publish(inboxTopic(b.id), forged);
  await pause(1500);
  assert.match(b.drops.slice(drops).join("; "), /not a frame/);
  await a.publish(inboxTopic(b.id), outbound.payload);
  assert.equal((await b.next(a.id)).text, "first contact");
});

test("the broker refuses wildcards and other clients' private topics", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const { client: stranger } = await signedUp("sx");
  await stranger.connect();
  const refused = [
    "#",
    "cv/+",
    "cv/#",
    "hs/+",
    "gm/+",
    "gm/#",
    "u/+/presence",
    "+/+",
    `u/${b.id}/inbox`,
    `u/${b.id}/graph`,
    // The same topics behind a shared subscription, and the broker's own.
    `$share/g/u/${b.id}/inbox`,
    `$queue/u/${b.id}/inbox`,
    "$share/g/#",
    "$share/g/cv/+",
    "$SYS/#",
    // A friendship has two lanes and no third.
    `cv/${crypto.randomBytes(32).toString("hex")}/2`,
    `hs/${crypto.randomBytes(32).toString("hex")}/2`,
  ];
  for (const filter of refused) {
    assert.deepEqual(await stranger.subscribe([filter]), [filter], `${filter} was granted`);
  }
  await stranger.publish(inboxTopic(b.id), "not a frame");
  await a.send(b.id, "still working");
  assert.equal((await b.next(a.id)).text, "still working");
});

test("an inbox takes a friend's publish and nobody else's", async (t) => {
  // The broker acknowledges a publish it refuses, so what tells the two apart
  // is what reaches the owner: each frame that arrives and is no frame is one
  // entry in the client's drops.
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const { client: stranger } = await signedUp("sy");
  await stranger.connect();
  const arrived = () => b.drops.filter((d) => d.includes(inboxTopic(b.id))).length;
  const before = arrived();
  for (let i = 0; i < 5; i++) await stranger.publish(inboxTopic(b.id), "not a frame");
  await a.publish(inboxTopic(b.id), "not a frame");
  for (let i = 0; i < 60 && arrived() === before; i++) await pause(50);
  await pause(500);
  assert.equal(arrived() - before, 1, "only the friend's publish reached the inbox");
});

test("what a stranger publishes to the inbox of someone offline is not kept for them", async (t) => {
  // An offline client's queue has a length, and a full one loses its oldest
  // entry: only who may reach the owner may take room in it.
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const { client: stranger } = await signedUp("sz");
  await stranger.connect();
  await b.close();
  for (let i = 0; i < 5; i++) await stranger.publish(inboxTopic(b.id), "not a frame");
  await a.publish(inboxTopic(b.id), "not a frame");
  await b.auth.renew();
  await b.connect();
  const arrived = () => b.drops.filter((d) => d.includes(inboxTopic(b.id))).length;
  for (let i = 0; i < 60 && arrived() === 0; i++) await pause(50);
  await pause(500);
  assert.equal(arrived(), 1, "only the friend's publish waited in the queue");
});

test("someone who was blocked no longer reaches the inbox", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const arrived = () => b.drops.filter((d) => d.includes(inboxTopic(b.id))).length;
  await a.publish(inboxTopic(b.id), "not a frame");
  for (let i = 0; i < 60 && arrived() === 0; i++) await pause(50);
  assert.equal(arrived(), 1, "a friend's publish arrives");
  await b.api.block(a.id);
  await a.publish(inboxTopic(b.id), "not a frame");
  await pause(1000);
  assert.equal(arrived(), 1, "a publish after the block arrived");
});

test("a group mailbox delivers to whoever subscribes by its id, from whoever publishes by it", async (t) => {
  // The mailbox id is the permission, as a conversation id is: the server
  // gives it to the group's members and to nobody else.
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const mailbox = `gm/${crypto.randomBytes(32).toString("hex")}`;
  assert.deepEqual(await b.subscribe([mailbox]), [], "the broker refused a mailbox named by its id");
  await a.publish(mailbox, "not a frame");
  for (let i = 0; i < 60 && !b.drops.some((d) => d.includes(mailbox)); i++) await pause(50);
  assert.ok(
    b.drops.some((d) => d.includes(mailbox)),
    "nothing arrived on the mailbox",
  );
});

test("a peer's record is served under its id and verifies; an unknown id is a 404", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  for (const [me, peer] of [
    [a, b],
    [b, a],
  ] as const) {
    const record = await me.api.peerRecord(peer.id);
    assert.ok(recordMatchesId(record, peer.id));
  }
  await assert.rejects(a.api.peerRecord(peerId("00")), (e: unknown) => e instanceof ApiError && e.status === 404);
});

test("unfriending drops the live subscription immediately", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  await a.send(b.id, "before");
  await b.next(a.id);
  const [retired] = a.conversations.topicsOf(b.id);
  await a.api.remove(b.id);
  await pause(1000);
  const drops = b.drops.length;
  await a.publish(retired!, "not a frame");
  await pause(1500);
  assert.ok(!b.drops.slice(drops).some((d) => d.includes(retired!)), "the retired topic still delivered");
});

test("a client reconnects with fresh credentials and keeps its sessions", async (t) => {
  if (!(await stackUp(t))) return;
  const { a, b } = await friends();
  const one = await a.send(b.id, "one");
  await b.next(a.id);
  // b's receipt for "one" opens b's sending chain: "two" cannot be read without it.
  // Close only once it has arrived. EMQX 5.8.6 loses the whole session, in-flight
  // frames included, when a WebSocket client drops while the broker writes to it.
  assert.ok(await a.delivered(one.msgId), "b's receipt reached a before it closed");
  await a.close();
  assert.equal(await a.auth.refresh(), true);
  await a.connect();
  await b.send(a.id, "two");
  assert.equal((await a.next(b.id)).text, "two");
  await a.send(b.id, "three");
  assert.equal((await b.next(a.id)).text, "three");
});

test("a client is told about a new friendship without polling", async (t) => {
  if (!(await stackUp(t))) return;
  const [{ client: a }, { client: b, username }] = await Promise.all([signedUp("ga"), signedUp("gb")]);
  await Promise.all([a.connect(), b.connect()]);
  await a.api.invite(username);
  await b.api.accept(a.id);
  for (let i = 0; i < 40 && !a.conversations.peer(b.id); i++) await pause(100);
  assert.ok(a.conversations.peer(b.id), "the graph nudge synced the new friend");
  await a.send(b.id, "hello new friend");
  assert.equal((await b.next(a.id)).text, "hello new friend");
});
