// The push bridge's two decisions: who is online, and who gets woken.
//
// Both fail SILENTLY when they are wrong. A presence entry under the wrong name
// means a device is simply never woken, with no error anywhere; a wake sent to
// someone who is online is a buzz in their pocket while they are looking at the
// conversation. Neither shows up in a log you would think to read.
//
// `push/main.ts` connected to EMQX and opened a port at import time, so none of
// this could be tested. It exports `createPushBridge` now, with the database and
// APNs injected — so these run with no broker, no database and no Apple.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SendOutcome } from "../../src/server/apns";
import { createPushBridge, type PushDeps, pushSubscriptions } from "../../src/server/push";

const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);
const HASH = "c".repeat(64);

/** Records every wake, so a test can assert on who was NOT woken too. */
function spy(
  members: Record<string, string[]> = {},
  outcome: SendOutcome = "sent",
  owners: Record<string, string> = {},
) {
  const woke: string[] = [];
  const deps: PushDeps = {
    getMailboxOwner: async (id) => owners[id] ?? null,
    getTopicMembers: async (id) => members[id] ?? [],
    send: async (id) => {
      woke.push(id);
      return outcome;
    },
  };
  return { deps, woke };
}

const presence = (state: string) => Buffer.from(JSON.stringify({ s: state }));

// --- presence ----------------------------------------------------------------

test("a presence message adds and removes the id it names", async () => {
  const { deps } = spy();
  const b = createPushBridge(deps);

  await b.handleMessage(`u/${ID_A}/presence`, presence("online"));
  assert.ok(b.presence.has(ID_A), "online must be recorded");

  await b.handleMessage(`u/${ID_A}/presence`, presence("offline"));
  assert.ok(!b.presence.has(ID_A), "offline must clear it");
});

test("an empty payload — a cleared retained message — reads as offline", async () => {
  const { deps } = spy();
  const b = createPushBridge(deps);
  await b.handleMessage(`u/${ID_A}/presence`, presence("online"));
  await b.handleMessage(`u/${ID_A}/presence`, Buffer.alloc(0));
  assert.ok(!b.presence.has(ID_A), "a cleared retained message means gone, not unchanged");
});

test("a bare-string payload is understood, and anything else is offline", async () => {
  const { deps } = spy();
  const b = createPushBridge(deps);
  await b.handleMessage(`u/${ID_A}/presence`, Buffer.from("online"));
  assert.ok(b.presence.has(ID_A), "the non-JSON form still works");

  for (const junk of ["{", "null", "{}", '{"s":"maybe"}', "ONLINE"]) {
    await b.handleMessage(`u/${ID_A}/presence`, Buffer.from("online"));
    await b.handleMessage(`u/${ID_A}/presence`, Buffer.from(junk));
    assert.ok(!b.presence.has(ID_A), `"${junk}" must not read as online`);
  }
});

// The id pattern is spelled out in the route rather than left as `[^/]+`,
// precisely so a malformed topic cannot put a name into `online` that nothing
// else uses — the symptom of which is a device that quietly stops being woken.
test("a topic whose middle segment is not a client id is ignored", async () => {
  const { deps } = spy();
  const b = createPushBridge(deps);
  for (const topic of [
    "u/short/presence",
    `u/${ID_A.toUpperCase()}/presence`, // ids are lowercase hex
    `u/${ID_A}x/presence`,
    `u/${ID_A}/presence/extra`,
    `u//presence`,
    `u/${ID_A}/typing`,
  ]) {
    await b.handleMessage(topic, presence("online"));
    assert.equal(b.presence.size, 0, topic);
  }
});

// --- waking ------------------------------------------------------------------

test("a conversation message wakes the members who are offline", async () => {
  const { deps, woke } = spy({ [HASH]: [ID_A, ID_B] });
  const b = createPushBridge(deps);
  await b.handleMessage(`cv/${HASH}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke.sort(), [ID_A, ID_B].sort());
});

test("…and never someone who is online", async () => {
  const { deps, woke } = spy({ [HASH]: [ID_A, ID_B] });
  let clock = 0;
  const b = createPushBridge(deps, new Set(), { now: () => clock });
  await b.handleMessage(`u/${ID_A}/presence`, presence("online"));

  await b.handleMessage(`cv/${HASH}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke, [ID_B], "the online member must not be woken");

  // The sender being skipped is not a special case — it is this same rule, and
  // it only holds while their presence is current.
  await b.handleMessage(`u/${ID_A}/presence`, presence("offline"));
  clock += 60_000; // past the wake interval
  await b.handleMessage(`cv/${HASH}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke, [ID_B, ID_A, ID_B], "once offline again, they are woken");
});

test("a first message to an offline inbox wakes its owner, and an online owner is left alone", async () => {
  // A new conversation starts with an init on the recipient's inbox, before
  // either side uses the conversation topic: without this, a friend's first
  // message reaches an offline phone silently.
  const { deps, woke } = spy({});
  const b = createPushBridge(deps);
  await b.handleMessage(`u/${ID_A}/inbox`, Buffer.from("init ciphertext"));
  assert.deepEqual(woke, [ID_A]);
  await b.handleMessage(`u/${ID_A}/presence`, presence("online"));
  await b.handleMessage(`u/${ID_A}/inbox`, Buffer.from("init ciphertext"));
  assert.deepEqual(woke, [ID_A], "an online owner is reading already");
  for (const topic of [`u/${ID_A}x/inbox`, "u/short/inbox", `u/${ID_A.toUpperCase()}/inbox`, `u/${ID_A}/inbox/x`]) {
    await b.handleMessage(topic, Buffer.from("x"));
  }
  assert.deepEqual(woke, [ID_A], "a malformed inbox topic wakes nobody");
});

test("an unknown conversation id wakes nobody", async () => {
  // No members means a retired topic (an ex-friend still holds its id) or a
  // disagreement with friendships.convo_id. The wrong answer here would be to
  // wake everybody, or to throw.
  const { deps, woke } = spy({});
  const b = createPushBridge(deps);
  await b.handleMessage(`cv/${HASH}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke, []);
});

test("the payload is never inspected — a wake is content-free", async () => {
  const bodies: string[] = [];
  const b = createPushBridge({
    getMailboxOwner: async () => null,
    getTopicMembers: async () => [ID_A],
    send: async (_id, title, body) => {
      bodies.push(`${title}|${body}`);
      return "sent";
    },
  });
  await b.handleMessage(`cv/${HASH}`, Buffer.from("this is ciphertext and must not leak"));
  assert.deepEqual(bodies, ["New message|You have a new message"], "the notification says nothing about the message");
});

test("a database failure does not take the bridge down", async () => {
  // One bad message must not stop the process: the next one still has to be
  // handled, or a single poisoned topic ends push for everybody.
  const woke: string[] = [];
  const b = createPushBridge({
    getMailboxOwner: async () => null,
    getTopicMembers: async (id) => {
      if (id === HASH) throw new Error("pg is down");
      return [ID_B];
    },
    send: async (id) => {
      woke.push(id);
      return "sent";
    },
  });
  await b.handleMessage(`cv/${HASH}`, Buffer.from("x")); // must not throw
  await b.handleMessage(`cv/${"d".repeat(64)}`, Buffer.from("x"));
  assert.deepEqual(woke, [ID_B], "the bridge kept working after the failure");
});

test("a frame on a lane wakes the one who reads it, never the one who wrote it", async () => {
  // Lane 0 is written by the member whose id sorts first, lane 1 by the
  // other; whichever order the database hands the two in.
  for (const members of [
    [ID_A, ID_B],
    [ID_B, ID_A],
  ]) {
    for (const [lane, reader] of [
      ["0", ID_B],
      ["1", ID_A],
    ] as const) {
      const { deps, woke } = spy({ [HASH]: members });
      const b = createPushBridge(deps);
      await b.handleMessage(`cv/${HASH}/${lane}`, Buffer.from("ciphertext"));
      assert.deepEqual(woke, [reader], `lane ${lane} of ${members.map((m) => m[0])}`);
    }
  }
});

test("…and leaves a reader who is online alone", async () => {
  const { deps, woke } = spy({ [HASH]: [ID_A, ID_B] });
  const b = createPushBridge(deps);
  await b.handleMessage(`u/${ID_B}/presence`, presence("online"));
  await b.handleMessage(`cv/${HASH}/0`, Buffer.from("x"));
  assert.deepEqual(woke, []);
});

test("a lane of a conversation nobody holds wakes nobody, and costs one lookup", async () => {
  let lookups = 0;
  const woke: string[] = [];
  const b = createPushBridge({
    getMailboxOwner: async () => null,
    getTopicMembers: async () => {
      lookups++;
      return [];
    },
    send: async (id) => {
      woke.push(id);
      return "sent";
    },
  });
  for (let i = 0; i < 5; i++) await b.handleMessage(`cv/${HASH}/1`, Buffer.from("x"));
  assert.deepEqual(woke, []);
  assert.equal(lookups, 1);
});

test("the bridge listens on the shared conversation topics and on their lanes", () => {
  const topics = pushSubscriptions("g").map((s) => s.topic);
  assert.ok(topics.includes("$share/g/cv/+"));
  assert.ok(topics.includes("$share/g/cv/+/+"));
  // The handshake wakes nobody: its first frame goes to an inbox.
  assert.ok(!topics.some((t) => t.includes("hs/")));
});

test("a malformed conversation topic is ignored rather than guessed at", async () => {
  const { deps, woke } = spy({ [HASH]: [ID_A] });
  const b = createPushBridge(deps);
  for (const topic of [
    `cv/${HASH}x`,
    "cv/short",
    `cv/${HASH.toUpperCase()}`,
    `cv/${HASH}/extra`,
    `cv/${HASH}/2`,
    `cv/${HASH}/0/0`,
    `cv/${HASH}/`,
    `gm/${HASH}/0`,
    "cv/",
  ]) {
    await b.handleMessage(topic, Buffer.from("x"));
  }
  assert.deepEqual(woke, []);
});

// --- health ------------------------------------------------------------------

// --- what a publisher can make the bridge do ------------------------------------

test("a flood into one inbox is one wake per interval, not one per frame", async () => {
  // Any account may publish into any inbox, and the bridge cannot see who did.
  const { deps, woke } = spy({});
  let clock = 0;
  const b = createPushBridge(deps, new Set(), { now: () => clock, wakeIntervalMs: 60_000 });
  for (let i = 0; i < 500; i++) await b.handleMessage(`u/${ID_A}/inbox`, Buffer.from("junk"));
  assert.deepEqual(woke, [ID_A], "500 frames sounded more than one alert");

  clock += 59_999;
  await b.handleMessage(`u/${ID_A}/inbox`, Buffer.from("junk"));
  assert.equal(woke.length, 1);
  clock += 1;
  await b.handleMessage(`u/${ID_A}/inbox`, Buffer.from("junk"));
  assert.equal(woke.length, 2, "a new interval wakes again");
});

test("a conversation and an inbox share one recipient's interval", async () => {
  const { deps, woke } = spy({ [HASH]: [ID_A, ID_B] });
  const b = createPushBridge(deps, new Set(), { now: () => 0 });
  await b.handleMessage(`u/${ID_A}/inbox`, Buffer.from("init"));
  await b.handleMessage(`cv/${HASH}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke, [ID_A, ID_B]);
});

test("an unknown conversation id costs one lookup, not one per frame", async () => {
  let lookups = 0;
  let clock = 0;
  const b = createPushBridge(
    {
      getMailboxOwner: async () => null,
      getTopicMembers: async () => {
        lookups++;
        return [];
      },
      send: async () => "sent",
    },
    new Set(),
    { now: () => clock, unknownTtlMs: 1000 },
  );
  for (let i = 0; i < 100; i++) await b.handleMessage(`cv/${HASH}`, Buffer.from("x"));
  assert.equal(lookups, 1);
  clock += 1000;
  await b.handleMessage(`cv/${HASH}`, Buffer.from("x"));
  assert.equal(lookups, 2, "an id is looked up again once the memory lapses");
});

test("random ids cannot grow the bridge's memory past its bound", async () => {
  const { deps } = spy({});
  const b = createPushBridge(deps, new Set(), { now: () => 0, maxTracked: 100 });
  for (let i = 0; i < 1000; i++) {
    const id = i.toString(16).padStart(64, "0");
    await b.handleMessage(`u/${id}/inbox`, Buffer.from("x"));
    await b.handleMessage(`cv/${id}`, Buffer.from("x"));
  }
  assert.deepEqual(b.tracked(), { woken: 100, unknown: 100 });
});

// --- group mailboxes -----------------------------------------------------------

const BOX = "e".repeat(64);

test("a frame on a group mailbox wakes its owner, and nobody else", async () => {
  // A mailbox belongs to one member of one group: a frame there is for them,
  // not for the group. The other members each have a mailbox of their own.
  const { deps, woke } = spy({ [BOX]: [ID_B] }, "sent", { [BOX]: ID_A });
  const b = createPushBridge(deps);
  await b.handleMessage(`gm/${BOX}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke, [ID_A]);
});

test("…and leaves an owner who is online alone", async () => {
  const { deps, woke } = spy({}, "sent", { [BOX]: ID_A });
  const b = createPushBridge(deps);
  await b.handleMessage(`u/${ID_A}/presence`, presence("online"));
  await b.handleMessage(`gm/${BOX}`, Buffer.from("ciphertext"));
  assert.deepEqual(woke, []);
});

test("a mailbox nobody holds wakes nobody, and costs one lookup, not one per frame", async () => {
  // A retired mailbox id keeps receiving for a while: members who have not
  // read the new roster yet still publish there.
  let lookups = 0;
  let clock = 0;
  const woke: string[] = [];
  const b = createPushBridge(
    {
      getMailboxOwner: async () => {
        lookups++;
        return null;
      },
      getTopicMembers: async () => [ID_A],
      send: async (id) => {
        woke.push(id);
        return "sent";
      },
    },
    new Set(),
    { now: () => clock, unknownTtlMs: 1000 },
  );
  for (let i = 0; i < 100; i++) await b.handleMessage(`gm/${BOX}`, Buffer.from("x"));
  assert.deepEqual([lookups, woke], [1, []]);
  clock += 1000;
  await b.handleMessage(`gm/${BOX}`, Buffer.from("x"));
  assert.equal(lookups, 2, "an id is looked up again once the memory lapses");
});

test("a mailbox and a conversation with the same id are told apart", async () => {
  // The two ids are drawn apart, but nothing stops a client publishing to
  // cv/{a mailbox id}: that must not silence the mailbox for five minutes.
  const { deps, woke } = spy({}, "sent", { [BOX]: ID_A });
  const b = createPushBridge(deps, new Set(), { now: () => 0 });
  await b.handleMessage(`cv/${BOX}`, Buffer.from("x"));
  assert.deepEqual(woke, [], "no friendship holds this id");
  await b.handleMessage(`gm/${BOX}`, Buffer.from("x"));
  assert.deepEqual(woke, [ID_A]);
});

test("a busy group is one wake per interval for each member, not one per frame", async () => {
  const { deps, woke } = spy({}, "sent", { [BOX]: ID_A });
  let clock = 0;
  const b = createPushBridge(deps, new Set(), { now: () => clock, wakeIntervalMs: 60_000 });
  for (let i = 0; i < 50; i++) await b.handleMessage(`gm/${BOX}`, Buffer.from("x"));
  assert.deepEqual(woke, [ID_A]);
  clock += 60_000;
  await b.handleMessage(`gm/${BOX}`, Buffer.from("x"));
  assert.deepEqual(woke, [ID_A, ID_A]);
});

test("a malformed mailbox topic is ignored rather than guessed at", async () => {
  const { deps, woke } = spy({}, "sent", { [BOX]: ID_A });
  const b = createPushBridge(deps);
  for (const topic of [`gm/${BOX}/x`, `gm/${BOX.slice(1)}`, `gm/${BOX.toUpperCase()}`, "gm/", `xgm/${BOX}`]) {
    await b.handleMessage(topic, Buffer.from("x"));
  }
  assert.deepEqual(woke, []);
});
