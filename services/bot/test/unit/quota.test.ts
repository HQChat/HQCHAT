// The AI reply counts on disk (src/quota.ts): a file that cannot be used is
// an empty day and never stops the bot, a write replaces the file whole or
// leaves it as it was, and the per-minute window forgets quiet peers.

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { getLogLevel, setLogLevel } from "@hqchat/common/logger";
import { Quota } from "../../src/quota";

const LIMITS = { perMinute: 2, perDay: 3, globalPerDay: 100 };
const NOON = Date.UTC(2026, 9, 25, 12);

/** Runs `body` with a quota file path in a directory of its own. */
function withFile(body: (file: string, dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-quota-"));
  try {
    body(path.join(dir, "quota.json"), dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const UNUSABLE: Record<string, string> = {
  "cut short": '{"day":"2026-10-25","global":2,"pe',
  empty: "",
  "not an object": "null",
  "a list": "[]",
  "no day": '{"global":2,"peers":{}}',
  "a count that is not a number": '{"day":"2026-10-25","global":"2","peers":{}}',
  "a negative count": '{"day":"2026-10-25","global":-1,"peers":{}}',
  "peers that are not counts": '{"day":"2026-10-25","global":2,"peers":{"a":"x"}}',
  "peers that are a list": '{"day":"2026-10-25","global":2,"peers":[1]}',
};

for (const [what, content] of Object.entries(UNUSABLE)) {
  test(`a quota file that is ${what} is an empty day, said once`, () => {
    withFile((file) => {
      fs.writeFileSync(file, content);
      const said: string[] = [];
      const quota = new Quota(file, LIMITS, (m) => said.push(m));
      assert.equal(said.length, 1);
      assert.doesNotMatch(said[0] ?? "", /2026-10-25/, "nothing of the file is quoted");
      assert.equal(quota.left("a", NOON), LIMITS.perDay);
      assert.equal(quota.take("a", NOON), null);
      assert.equal(quota.left("a", NOON), LIMITS.perDay - 1);
      assert.equal(said.length, 1, "and not again");
      assert.equal(new Quota(file, LIMITS, (m) => said.push(m)).left("a", NOON), LIMITS.perDay - 1);
      assert.equal(said.length, 1, "the file written since is a good one");
    });
  });
}

test("a quota file that cannot be read is an empty day, said once", () => {
  withFile((file) => {
    fs.mkdirSync(file);
    const said: string[] = [];
    const quota = new Quota(file, LIMITS, (m) => said.push(m));
    assert.equal(said.length, 1);
    assert.equal(quota.left("a", NOON), LIMITS.perDay);
  });
});

test("left to itself, the quota says it in the bot's log", (t) => {
  withFile((file) => {
    fs.writeFileSync(file, "{");
    const warned = t.mock.method(console, "warn", () => {});
    const level = getLogLevel();
    setLogLevel("warn");
    try {
      new Quota(file, LIMITS);
    } finally {
      setLogLevel(level);
    }
    assert.equal(warned.mock.callCount(), 1);
    assert.match(String(warned.mock.calls[0]?.arguments[0]), /^\[bot\] the quota file/);
  });
});

test("no quota file is a first start: nothing is said", () => {
  withFile((file) => {
    const said: string[] = [];
    const quota = new Quota(file, LIMITS, (m) => said.push(m));
    assert.equal(quota.take("a", NOON), null);
    assert.deepEqual(said, []);
  });
});

test("a write replaces the file whole: owner-only, and nothing else is left beside it", () => {
  withFile((file, dir) => {
    const quota = new Quota(file, LIMITS);
    assert.equal(quota.take("a", NOON), null);
    assert.equal(quota.take("b", NOON + 1), null);
    assert.deepEqual(fs.readdirSync(dir), ["quota.json"]);
    // One open file for both looks: its mode and what it holds.
    const fd = fs.openSync(file, "r");
    try {
      assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(fs.readFileSync(fd, "utf8")), {
        day: "2026-10-25",
        global: 2,
        peers: { a: 1, b: 1 },
      });
    } finally {
      fs.closeSync(fd);
    }
  });
});

test("a write that stops half way leaves the file with the counts it had", (t) => {
  withFile((file, dir) => {
    const quota = new Quota(file, LIMITS);
    assert.equal(quota.take("a", NOON), null);
    const before = fs.readFileSync(file, "utf8");

    const write = fs.writeFileSync;
    const full = t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string) => {
      write(target, data.slice(0, Math.floor(data.length / 2)));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    });
    assert.throws(() => quota.take("a", NOON + 1), /ENOSPC/);
    assert.equal(full.mock.callCount(), 1);
    full.mock.restore();

    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(fs.readdirSync(dir), ["quota.json"], "the half-written file is removed");
    const said: string[] = [];
    assert.equal(new Quota(file, LIMITS, (m) => said.push(m)).left("a", NOON), LIMITS.perDay - 1);
    assert.deepEqual(said, []);
  });
});

test("a temporary file left by a stopped write does not get in the way", () => {
  withFile((file, dir) => {
    fs.writeFileSync(path.join(dir, ".quota.json.tmp"), '{"day":"20');
    const quota = new Quota(file, LIMITS);
    assert.equal(quota.take("a", NOON), null);
    assert.deepEqual(fs.readdirSync(dir), ["quota.json"]);
    assert.equal(new Quota(file, LIMITS).left("a", NOON), LIMITS.perDay - 1);
  });
});

test("the per-minute window keeps only the peers of the last minute", () => {
  withFile((file) => {
    const quota = new Quota(file, { perMinute: 2, perDay: 1000, globalPerDay: 1000 });
    for (let i = 0; i < 50; i++) assert.equal(quota.take(`peer${i}`, NOON + i), null);
    assert.equal(quota.watched, 50);

    // A minute on, one peer asks: the fifty before it are forgotten.
    assert.equal(quota.take("late", NOON + 60_050), null);
    assert.equal(quota.watched, 1);

    // The limit itself is unchanged: two a minute, then the window moves on.
    assert.equal(quota.take("late", NOON + 60_051), null);
    assert.equal(quota.take("late", NOON + 60_052), "minute");
    assert.equal(quota.take("late", NOON + 120_051), null);
    assert.equal(quota.take("late", NOON + 120_052), null);
    assert.equal(quota.take("late", NOON + 120_053), "minute");
    assert.equal(quota.watched, 1);
  });
});

test("a refused reply does not keep its peer in the window", () => {
  withFile((file) => {
    const quota = new Quota(file, { perMinute: 2, perDay: 1, globalPerDay: 1000 });
    assert.equal(quota.take("a", NOON), null);
    assert.equal(quota.take("a", NOON + 61_000), "day");
    assert.equal(quota.watched, 0);
  });
});
