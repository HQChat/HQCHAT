// When the bot's welcome goes (src/bot.ts Bot). The server befriends the bot
// at sign-up, and a welcome sent at once puts a key exchange on the wire
// seconds after an account's first connect: the same burst, at the same
// moment, for every new account. The welcome waits a time drawn for each
// friend instead, unless the friend writes first.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CoreEffect } from "@hqchat/common/core";
import type { CoreClient } from "@hqchat/common/core-client";
import { Bot, Greeted, WELCOME_DELAY, welcomeDelayFrom } from "../../src/bot";

const MIN = 120_000;
const MAX = 600_000;

function fakeClient(friends: string[] = ["friend"]) {
  let emit: (e: CoreEffect) => void = () => {};
  let hear: (m: { peer: string; text: string }) => void = () => {};
  const sent: Array<{ peer: string; text: string }> = [];
  const client = {
    onMessage: (fn: (m: { peer: string; text: string }) => void) => {
      hear = fn;
    },
    onEffect: (fn: (e: CoreEffect) => void) => {
      emit = fn;
    },
    run: (command: () => CoreEffect[]) => command(),
    send: (peer: string, text: string) => {
      sent.push({ peer, text });
      return `m${sent.length}`;
    },
    engine: {
      friends: () => friends.map((id) => ({ id, username: id })),
      retry: () => [],
    },
  };
  const welcomes = () => sent.filter((s) => /welcome to hqchat/.test(s.text));
  return {
    client: client as unknown as CoreClient,
    emit: (e: CoreEffect) => emit(e),
    hear: (peer: string, text: string) => hear({ peer, text }),
    sent,
    welcomes,
  };
}

function withBot(
  friends: string[],
  draw: (min: number, max: number) => number,
  body: (t: ReturnType<typeof fakeClient> & { bot: Bot; greeted: Greeted; at: (ms: number) => void }) => void,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-delay-"));
  try {
    const greeted = new Greeted(path.join(dir, "greeted.json"));
    const fake = fakeClient(friends);
    let now = 1_000_000;
    const bot = new Bot(fake.client, greeted, "helper", 60_000, undefined, () => now, { minMs: MIN, maxMs: MAX, draw });
    body({ ...fake, bot, greeted, at: (ms) => (now = 1_000_000 + ms) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a new friend is not welcomed at once, and is welcomed once its time has come", () => {
  withBot(
    ["friend"],
    () => 300_000,
    ({ bot, emit, welcomes, at }) => {
      emit({ kind: "friendsChanged" } as CoreEffect);
      assert.equal(welcomes().length, 0, "nothing on the wire right after the friendship");

      at(299_000);
      bot.retryGreetings();
      assert.equal(welcomes().length, 0, "not before the drawn time");

      at(300_000);
      bot.retryGreetings();
      assert.equal(welcomes().length, 1);
      assert.equal(welcomes()[0]!.peer, "friend");

      at(900_000);
      bot.retryGreetings();
      emit({ kind: "friendsChanged" } as CoreEffect);
      assert.equal(welcomes().length, 1, "and only once");
    },
  );
});

test("the time is drawn once for a friend, inside the window it was given", () => {
  const asked: Array<[number, number]> = [];
  withBot(
    ["friend"],
    (min, max) => {
      asked.push([min, max]);
      return max;
    },
    ({ bot, emit, welcomes, at }) => {
      emit({ kind: "friendsChanged" } as CoreEffect);
      for (let ms = 15_000; ms < MAX; ms += 15_000) {
        at(ms);
        bot.retryGreetings();
        emit({ kind: "friendsChanged" } as CoreEffect);
      }
      assert.equal(welcomes().length, 0, "looking again does not bring it forward");
      assert.deepEqual(asked, [[MIN, MAX]], "and does not draw again, which would put it off for ever");

      at(MAX);
      bot.retryGreetings();
      assert.equal(welcomes().length, 1);
    },
  );
});

test("each friend gets a time of its own", () => {
  const times = [150_000, 450_000];
  withBot(
    ["early", "late"],
    () => times.shift()!,
    ({ bot, emit, welcomes, at }) => {
      emit({ kind: "friendsChanged" } as CoreEffect);
      at(150_000);
      bot.retryGreetings();
      assert.deepEqual(
        welcomes().map((w) => w.peer),
        ["early"],
      );
      at(450_000);
      bot.retryGreetings();
      assert.deepEqual(
        welcomes().map((w) => w.peer),
        ["early", "late"],
      );
    },
  );
});

test("a friend who writes first is welcomed at once, before the answer", () => {
  withBot(
    ["friend"],
    () => MAX,
    ({ emit, hear, sent, welcomes, at }) => {
      emit({ kind: "friendsChanged" } as CoreEffect);
      at(5_000);
      hear("friend", "/help");
      assert.equal(welcomes().length, 1, "the person started: there is nothing left to hide by waiting");
      assert.match(sent[0]!.text, /welcome to hqchat/, "the welcome comes first");
      assert.ok(sent.length >= 2, "and the question is answered");
    },
  );
});

test("a friend already welcomed is neither timed nor welcomed again", () => {
  let draws = 0;
  withBot(
    ["friend"],
    () => {
      draws += 1;
      return MIN;
    },
    ({ bot, emit, greeted, hear, welcomes, at }) => {
      greeted.add("friend");
      emit({ kind: "friendsChanged" } as CoreEffect);
      at(MAX);
      bot.retryGreetings();
      hear("friend", "/help");
      assert.equal(welcomes().length, 0);
      assert.equal(draws, 0);
    },
  );
});

test("without a window the welcome goes at once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-delay-"));
  try {
    const fake = fakeClient();
    new Bot(fake.client, new Greeted(path.join(dir, "greeted.json")), "helper", 60_000);
    fake.emit({ kind: "friendsChanged" } as CoreEffect);
    assert.equal(fake.welcomes().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the deployed window is 2 to 10 minutes, and the environment can move it", () => {
  assert.deepEqual({ minMs: WELCOME_DELAY.minMs, maxMs: WELCOME_DELAY.maxMs }, { minMs: 120_000, maxMs: 600_000 });
  assert.deepEqual(welcomeDelayFrom({ BOT_WELCOME_MIN_S: "30", BOT_WELCOME_MAX_S: "90" }), {
    minMs: 30_000,
    maxMs: 90_000,
  });
  assert.deepEqual(welcomeDelayFrom({ BOT_WELCOME_MIN_S: "0", BOT_WELCOME_MAX_S: "0" }), { minMs: 0, maxMs: 0 });
  assert.deepEqual(
    welcomeDelayFrom({ BOT_WELCOME_MIN_S: "600", BOT_WELCOME_MAX_S: "60" }),
    { minMs: 120_000, maxMs: 600_000 },
    "a window that ends before it starts is refused, not guessed at",
  );
  assert.deepEqual(welcomeDelayFrom({ BOT_WELCOME_MIN_S: "soon" }), { minMs: 120_000, maxMs: 600_000 });
});

test("the default draw stays inside the window", () => {
  for (let i = 0; i < 200; i++) {
    const t = WELCOME_DELAY.draw!(MIN, MAX);
    assert.ok(Number.isInteger(t) && t >= MIN && t <= MAX, `${t}`);
  }
});
