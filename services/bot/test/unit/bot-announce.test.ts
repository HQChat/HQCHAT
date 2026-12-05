// Announcements (src/announce.ts): an operator drafts free text, sees it and
// who gets it, and only `/announce send` sends it, to every friend who can
// still read, once each; anyone else gets the bot's usual answer.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CoreEffect, CoreFriend } from "@hqchat/common/core";
import type { CoreClient } from "@hqchat/common/core-client";
import { ANNOUNCE_MAX, Announcer, operatorsOf } from "../../src/announce";
import { Bot, Greeted } from "../../src/bot";

const OP = "a".repeat(64);
const STRANGER = "b".repeat(64);

function fakeClient(friends: Partial<CoreFriend>[], failFor: string[] = []) {
  let onMessage: (m: { peer: string; text: string }) => void = () => {};
  let emit: (e: CoreEffect) => void = () => {};
  const sent: { peer: string; text: string; id: string }[] = [];
  const retried: string[] = [];
  const client = {
    onMessage: (fn: typeof onMessage) => {
      onMessage = fn;
    },
    onEffect: (fn: (e: CoreEffect) => void) => {
      emit = fn;
    },
    run: (command: () => CoreEffect[]) => command(),
    send: (peer: string, text: string) => {
      if (failFor.includes(peer)) throw new Error("no session");
      const id = `m${sent.length + 1}`;
      sent.push({ peer, text, id });
      return id;
    },
    engine: {
      friends: () => friends,
      retry: (msgId: string) => {
        retried.push(msgId);
        return [];
      },
      setUsername: () => [],
    },
  };
  return {
    client: client as unknown as CoreClient,
    message: (peer: string, text: string) => onMessage({ peer, text }),
    emit: (e: CoreEffect) => emit(e),
    sent,
    retried,
  };
}

function setup(friends: Partial<CoreFriend>[], failFor: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-announce-"));
  const fake = fakeClient(friends, failFor);
  const say = (peer: string, text: string) => fake.client.send(peer, text);
  const announcer = new Announcer(fake.client, new Set([OP]), dir, say, 0);
  const bot = new Bot(fake.client, new Greeted(path.join(dir, "greeted.json")), "helper", 60_000, undefined, announcer);
  const toOperator = () => fake.sent.filter((s) => s.peer === OP).map((s) => s.text);
  const toOthers = () => fake.sent.filter((s) => s.peer !== OP);
  const done = () => new Promise((r) => setTimeout(r, 20));
  return { ...fake, dir, bot, announcer, toOperator, toOthers, done };
}

const FRIENDS: Partial<CoreFriend>[] = [
  { id: OP, username: "op" },
  { id: "1".repeat(64), username: "alice" },
  { id: "2".repeat(64), username: "bob" },
  { id: "3".repeat(64), username: "blocked", blockedAt: 1 },
  { id: "4".repeat(64), username: "gone", vanishedAt: 1 },
];

test("BOT_OPERATORS takes peer ids, in any case, and drops anything else", () => {
  assert.deepEqual([...operatorsOf(` ${OP.toUpperCase()}, nope,${"c".repeat(64)} `)], [OP, "c".repeat(64)]);
  assert.equal(operatorsOf(undefined).size, 0);
  assert.equal(operatorsOf("").size, 0);
});

test("a draft is previewed with its reach, and only /announce send sends it, as written", async () => {
  const t = setup(FRIENDS);
  try {
    const text = "HQChat moves to a new encryption on Monday.\n\nUpdate the app then.";
    t.message(OP, `/announce ${text}`);
    assert.equal(t.toOthers().length, 0, "a draft sends nothing");
    assert.match(t.toOperator()[0]!, /to 2 people/);
    assert.ok(t.toOperator()[0]!.includes(text), "the preview is the text, case and line breaks kept");

    t.message(OP, "/announce send");
    await t.done();
    assert.deepEqual(
      t.toOthers().map((s) => [s.peer, s.text]),
      [
        ["1".repeat(64), text],
        ["2".repeat(64), text],
      ],
      "every friend who can read, not the operator, the blocked or the vanished",
    );
    assert.match(t.toOperator().at(-1)!, /sent to 2 people/);

    t.message(OP, "/announce send");
    assert.match(t.toOperator().at(-1)!, /nothing drafted/, "a sent draft is gone");
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("someone who is not an operator gets the usual answer, and nothing is sent", async () => {
  const t = setup([...FRIENDS, { id: STRANGER, username: "eve" }]);
  try {
    t.message(STRANGER, "/announce everyone send me money");
    t.message(STRANGER, "/announce send");
    await t.done();
    const toStranger = t.sent.filter((s) => s.peer === STRANGER).map((s) => s.text);
    assert.equal(toStranger.length, 2, "the bot answers as it answers any message");
    assert.ok(!toStranger.some((s) => s.includes("drafted") || s.includes("sending to")));
    assert.ok(!t.sent.some((s) => s.peer !== STRANGER), "nobody else hears of it");
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("cancel drops a draft, and an overlong one is refused", () => {
  const t = setup(FRIENDS);
  try {
    t.message(OP, "/announce hello");
    t.message(OP, "/announce cancel");
    assert.match(t.toOperator().at(-1)!, /dropped/);
    t.message(OP, "/announce");
    assert.match(t.toOperator().at(-1)!, /nothing drafted/);
    t.message(OP, `/announce ${"x".repeat(ANNOUNCE_MAX + 1)}`);
    assert.match(t.toOperator().at(-1)!, /the most is 2000/);
    t.message(OP, "/announce send");
    assert.equal(t.toOthers().length, 0);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("sending the same text again reaches only those who missed it", async () => {
  const t = setup(FRIENDS, ["2".repeat(64)]);
  try {
    t.message(OP, "/announce once each");
    t.message(OP, "/announce send");
    await t.done();
    assert.deepEqual(
      t.toOthers().map((s) => s.peer),
      ["1".repeat(64)],
    );
    assert.match(t.toOperator().at(-1)!, /1 could not be sent/);
    // The failed one stays drafted; the next send skips who already has it.
    t.message(OP, "/announce send");
    await t.done();
    assert.deepEqual(
      t.toOthers().map((s) => s.peer),
      ["1".repeat(64)],
      "nobody gets it twice",
    );
    assert.match(t.toOperator().at(-1)!, /1 already had it/);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("an announcement the core marks failed is retried like a welcome", async () => {
  const t = setup(FRIENDS);
  try {
    t.message(OP, "/announce retry me");
    t.message(OP, "/announce send");
    await t.done();
    const first = t.toOthers()[0]!;
    t.emit({ kind: "messageStatus", msgId: first.id, state: "failed" } as CoreEffect);
    t.bot.retryGreetings();
    assert.deepEqual(t.retried, [first.id]);
    t.emit({ kind: "messageStatus", msgId: first.id, state: "sent" } as CoreEffect);
    assert.ok(!t.announcer.owns(first.id), "settled once the broker took it");
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});
