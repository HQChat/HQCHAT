// The bot's welcome (src/bot.ts Bot): the server befriends a new account
// before its app publishes prekeys, so the first welcome fails; the bot sends
// the same message again until the broker takes it, then until the friend
// confirms it, and greets once.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CoreEffect } from "@hqchat/common/core";
import type { CoreClient } from "@hqchat/common/core-client";
import { Bot, Greeted, RESEND_FIRST_MS, RESEND_GIVE_UP_MS } from "../../src/bot";

/**
 * `onSend` runs inside `send`, before it returns the id, the way the real
 * client hands out the message's effects: it may emit, or throw.
 */
function fakeClient(onSend: (msgId: string, emit: (e: CoreEffect) => void) => void = () => {}) {
  let emit: (e: CoreEffect) => void = () => {};
  const sent: string[] = [];
  const retried: string[] = [];
  const client = {
    onMessage: () => {},
    onEffect: (fn: (e: CoreEffect) => void) => {
      emit = fn;
    },
    run: (command: () => CoreEffect[]) => command(),
    send: (_peer: string, text: string) => {
      sent.push(text);
      const msgId = `m${sent.length}`;
      onSend(msgId, emit);
      return msgId;
    },
    engine: {
      friends: () => [{ id: "friend", username: "alice" }],
      retry: (msgId: string) => {
        retried.push(msgId);
        return [];
      },
    },
  };
  return { client: client as unknown as CoreClient, emit: (e: CoreEffect) => emit(e), sent, retried };
}

test("a failed welcome is retried as the same message until the friend confirms it, and only once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-greet-"));
  try {
    const greeted = new Greeted(path.join(dir, "greeted.json"));
    const { client, emit, sent, retried } = fakeClient();
    const bot = new Bot(client, greeted, "helper", 60_000);

    bot.greetFriends();
    assert.equal(sent.length, 1);
    assert.match(sent.join(), /welcome to hqchat, @alice/);

    emit({ kind: "messageStatus", msgId: "m1", state: "failed" } as CoreEffect);
    bot.greetFriends();
    assert.equal(sent.length, 1, "a friend change does not send a second welcome");
    bot.retryGreetings();
    assert.deepEqual(retried, ["m1"]);
    bot.retryGreetings();
    assert.deepEqual(retried, ["m1"], "nothing is retried while the retry is under way");

    emit({ kind: "messageStatus", msgId: "m1", state: "sent" } as CoreEffect);
    assert.ok(!greeted.has("friend"), "the broker taking it is not the friend having it");
    emit({ kind: "messageStatus", msgId: "m1", state: "delivered" } as CoreEffect);
    assert.ok(greeted.has("friend"));
    bot.greetFriends();
    bot.retryGreetings();
    assert.equal(sent.length, 1);
    assert.deepEqual(retried, ["m1"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function withGreeted(body: (greeted: Greeted) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-greet-"));
  try {
    body(new Greeted(path.join(dir, "greeted.json")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a welcome that fails before send returns is still retried", () => {
  withGreeted((greeted) => {
    const { client, sent, retried } = fakeClient((msgId, emit) =>
      emit({ kind: "messageStatus", msgId, state: "failed" } as CoreEffect),
    );
    const bot = new Bot(client, greeted, "helper", 60_000);
    bot.greetFriends();
    bot.retryGreetings();
    assert.deepEqual(retried, ["m1"], "the failure reported during send counts");
    assert.equal(sent.length, 1, "and it is the same welcome that goes again");
    assert.ok(!greeted.has("friend"));
  });
});

test("a welcome confirmed before send returns counts as greeted", () => {
  withGreeted((greeted) => {
    const { client, sent } = fakeClient((msgId, emit) => {
      emit({ kind: "messageStatus", msgId, state: "queued" } as CoreEffect);
      emit({ kind: "messageStatus", msgId, state: "delivered" } as CoreEffect);
    });
    const bot = new Bot(client, greeted, "helper", 60_000);
    bot.greetFriends();
    assert.ok(greeted.has("friend"));
    bot.retryGreetings();
    assert.equal(sent.length, 1);
  });
});

test("a welcome that keeps failing goes again less and less often, then is let go", () => {
  withGreeted((greeted) => {
    let now = 1_000_000;
    const { client, emit, sent, retried } = fakeClient();
    const bot = new Bot(client, greeted, "helper", 60_000, undefined, () => now);
    bot.greetFriends();
    const fail = () => emit({ kind: "messageStatus", msgId: "m1", state: "failed" } as CoreEffect);
    fail();
    bot.retryGreetings();
    assert.equal(retried.length, 1, "the first retry goes at the next look");
    // Each try claims the friend's prekeys: the gaps double instead of
    // spending the bot's hourly claims on an account that has none.
    const gaps: number[] = [];
    let last = now;
    while (now - 1_000_000 < 3 * 60 * 60_000) {
      fail();
      const before = retried.length;
      for (;;) {
        now += 15_000;
        bot.retryGreetings();
        if (retried.length > before) break;
      }
      gaps.push(now - last);
      last = now;
    }
    assert.deepEqual(gaps.slice(0, 4), [30_000, 60_000, 120_000, 240_000]);
    assert.ok(Math.max(...gaps) <= 60 * 60_000, "never more than an hour apart");
    assert.ok(retried.length < 16, `${retried.length} tries in three hours, not one each 15 s`);
    assert.equal(sent.length, 1, "always the same welcome");

    fail();
    now += RESEND_GIVE_UP_MS;
    const before = retried.length;
    bot.retryGreetings();
    bot.retryGreetings();
    assert.equal(retried.length, before, "after two days it is let go");
    assert.equal(sent.length, 1, "and no new welcome replaces it");
  });
});

test("a welcome the broker took but the friend never confirmed goes again, less and less often, then is let go", () => {
  withGreeted((greeted) => {
    let clock = 0;
    const { client, sent, retried } = fakeClient((msgId, emit) =>
      emit({ kind: "messageStatus", msgId, state: "sent" } as CoreEffect),
    );
    const bot = new Bot(client, greeted, "helper", 60_000, undefined, () => clock);
    bot.greetFriends();
    bot.retryGreetings();
    assert.deepEqual(retried, [], "not before the first wait");

    clock = RESEND_FIRST_MS;
    bot.retryGreetings();
    assert.deepEqual(retried, ["m1"], "the same welcome goes again");
    clock += RESEND_FIRST_MS;
    bot.retryGreetings();
    assert.deepEqual(retried, ["m1"], "the next wait is twice as long");
    clock += RESEND_FIRST_MS;
    bot.retryGreetings();
    assert.deepEqual(retried, ["m1", "m1"]);
    assert.equal(sent.length, 1, "never a second welcome");
    assert.ok(!greeted.has("friend"));

    clock = RESEND_GIVE_UP_MS;
    bot.retryGreetings();
    assert.ok(greeted.has("friend"), "an account that never came online is let go");
    const tries = retried.length;
    clock += RESEND_GIVE_UP_MS;
    bot.retryGreetings();
    assert.equal(retried.length, tries);
    assert.equal(sent.length, 1);
  });
});

test("a welcome that could not be written is written again on the retry timer", () => {
  withGreeted((greeted) => {
    let fail = true;
    const { client, sent, emit } = fakeClient(() => {
      if (fail) throw new Error("no session yet");
    });
    const bot = new Bot(client, greeted, "helper", 60_000);
    bot.greetFriends();
    assert.equal(sent.length, 1);
    fail = false;
    bot.retryGreetings();
    assert.equal(sent.length, 2, "a new welcome goes");
    emit({ kind: "messageStatus", msgId: "m2", state: "delivered" } as CoreEffect);
    assert.ok(greeted.has("friend"));
    bot.retryGreetings();
    assert.equal(sent.length, 2, "and only until one is confirmed");
  });
});
