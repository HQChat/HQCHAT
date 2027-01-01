/**
 * The counters behind every limit the site keeps (src/limits.js): what `take`
 * counts and refuses, when a count starts again, and what it answers when the
 * object that holds the counts cannot be reached.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mock, test } from "node:test";

import { Counters, clear, take } from "../src/limits.js";
import { memoryCounters } from "./counters.mjs";

const START = Date.UTC(2026, 11, 21, 10, 0, 0);
const repo = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const env = () => ({ COUNTERS: memoryCounters(Counters) });

/** Runs a test with the clock held. */
const clocked = (name, fn) =>
  test(name, async () => {
    mock.timers.enable({ apis: ["Date"], now: START });
    try {
      await fn();
    } finally {
      mock.timers.reset();
    }
  });

clocked("a key is counted up to its limit, then refused", async () => {
  const e = env();
  const use = [{ key: "a", limit: 3, ttlS: 60 }];
  assert.deepEqual(await take(e, "s", use), { ok: true, counts: [1] });
  assert.deepEqual(await take(e, "s", use), { ok: true, counts: [2] });
  assert.deepEqual(await take(e, "s", use), { ok: true, counts: [3] });
  assert.deepEqual(await take(e, "s", use), { ok: false, over: 0 });
  assert.deepEqual(await take(e, "s", [{ key: "b", limit: 3, ttlS: 60 }]), { ok: true, counts: [1] }, "per key");
  assert.deepEqual(await take(e, "other", use), { ok: true, counts: [1] }, "and per scope");
});

clocked("uses sent together are counted one after the other, never past the limit", async () => {
  const e = env();
  const answers = await Promise.all(
    Array.from({ length: 200 }, () => take(e, "s", [{ key: "a", limit: 5, ttlS: 60 }])),
  );
  assert.deepEqual(
    answers
      .filter((a) => a.ok)
      .map((a) => a.counts[0])
      .sort(),
    [1, 2, 3, 4, 5],
  );
  assert.equal(answers.filter((a) => !a.ok && a.over === 0).length, 195);
});

clocked("several uses are counted together or not at all, and the answer names the first at its limit", async () => {
  const e = env();
  const uses = [
    { key: "once", limit: 1, ttlS: 60 },
    { key: "few", limit: 2, ttlS: 60 },
    { key: "many", limit: 3, ttlS: 60 },
  ];
  assert.deepEqual(await take(e, "s", uses), { ok: true, counts: [1, 1, 1] });
  assert.deepEqual(await take(e, "s", uses), { ok: false, over: 0 });
  assert.deepEqual(await take(e, "s", uses.slice(1)), { ok: true, counts: [2, 2] });
  assert.deepEqual(await take(e, "s", uses.slice(1)), { ok: false, over: 0 }, "`few` is full");
  const rows = e.COUNTERS.stores.get("s");
  assert.equal(rows.get("many").n, 2, "a refused take counted nothing");
  assert.deepEqual(await take(e, "s", uses.slice(2)), { ok: true, counts: [3] });
  assert.deepEqual(await take(e, "s", [{ key: "new", limit: 9, ttlS: 60 }, uses[2]]), { ok: false, over: 1 });
  assert.equal(rows.has("new"), false);
});

clocked("a count starts again once its time has passed since the last use", async () => {
  const e = env();
  const use = [{ key: "a", limit: 2, ttlS: 60 }];
  await take(e, "s", use);
  mock.timers.tick(50_000);
  await take(e, "s", use);
  mock.timers.tick(50_000);
  assert.deepEqual(await take(e, "s", use), { ok: false, over: 0 }, "50 s after the last use");
  mock.timers.tick(10_000);
  assert.deepEqual(await take(e, "s", use), { ok: true, counts: [1] }, "60 s after it");
});

clocked("rows whose time has passed are dropped, at most once a minute", async () => {
  const e = env();
  for (const key of ["a", "b", "c"]) await take(e, "s", [{ key, limit: 1, ttlS: 30 }]);
  const rows = e.COUNTERS.stores.get("s");
  mock.timers.tick(31_000);
  await take(e, "s", [{ key: "d", limit: 1, ttlS: 300 }]);
  assert.deepEqual([...rows.keys()], ["a", "b", "c", "d"], "the last sweep was under a minute ago");
  assert.deepEqual(await take(e, "s", [{ key: "a", limit: 1, ttlS: 30 }]), { ok: true, counts: [1] }, "yet a is free");
  mock.timers.tick(31_000);
  await take(e, "s", [{ key: "d", limit: 1, ttlS: 300 }]);
  assert.deepEqual([...rows.keys()], ["d"]);
});

clocked("clear forgets one key", async () => {
  const e = env();
  const use = [{ key: "a", limit: 1, ttlS: 60 }];
  await take(e, "s", use);
  await take(e, "s", [{ key: "b", limit: 1, ttlS: 60 }]);
  assert.deepEqual(await clear(e, "s", "a"), { ok: true });
  assert.deepEqual(await take(e, "s", use), { ok: true, counts: [1] });
  assert.deepEqual(await take(e, "s", [{ key: "b", limit: 1, ttlS: 60 }]), { ok: false, over: 0 });
});

test("when the object cannot be reached, the answer is a refusal that names no limit", async () => {
  const errors = mock.method(console, "error", () => {});
  try {
    const failing = (fetch) => ({ COUNTERS: { idFromName: (name) => name, get: () => ({ fetch }) } });
    const use = [{ key: "a", limit: 1, ttlS: 60 }];
    const down = failing(async () => {
      throw new TypeError("not reachable");
    });
    assert.deepEqual(await take(down, "s", use), { ok: false });
    assert.deepEqual(await clear(down, "s", "a"), { ok: false });
    assert.deepEqual(
      await take(
        failing(async () => new Response("busy", { status: 503 })),
        "s",
        use,
      ),
      { ok: false },
    );
    assert.deepEqual(
      await take(
        failing(async () => new Response("not json")),
        "s",
        use,
      ),
      { ok: false },
    );
    assert.deepEqual(await take({}, "s", use), { ok: false }, "no binding at all");
    assert.deepEqual(
      errors.mock.calls.map((call) => call.arguments),
      [
        ["counters unavailable", "TypeError"],
        ["counters unavailable", "TypeError"],
        ["counters unavailable", "status 503"],
        ["counters unavailable", "SyntaxError"],
        ["counters unavailable", "TypeError"],
      ],
    );
  } finally {
    errors.mock.restore();
  }
});

test("the deployment uploads every module the Worker imports, and binds the counters to their class", async () => {
  const tf = repo("infra/terraform/cloudflare.tf");
  const uploaded = [...tf.match(/site_modules\s*=\s*\[([^\]]*)\]/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const sources = readdirSync(new URL("../src/", import.meta.url)).filter((name) => name.endsWith(".js"));
  assert.deepEqual([...uploaded].sort(), sources.filter((name) => name !== "index.js").sort());
  for (const name of sources) {
    const imports = [...repo(`apps/site/src/${name}`).matchAll(/^(?:import|export) [^;]*? from "([^"]+)";$/gm)];
    for (const [, from] of imports) {
      assert.match(
        from,
        /^\.\/[a-z-]+\.js$/,
        `${name} imports ${from}: a module beside it, by the name it is uploaded under`,
      );
      assert.ok(uploaded.includes(from.slice(2)), `${from} is not in Terraform's site_modules`);
    }
  }

  // The binding, its class, and the class's first migration, in both configurations.
  const worker = await import("../src/index.js");
  assert.equal(worker.Counters, Counters, "the main module exports the class the binding names");
  assert.match(tf, /type\s*=\s*"durable_object_namespace"\s*name\s*=\s*"COUNTERS"\s*class_name\s*=\s*"Counters"/);
  assert.match(tf, /migrations = \{\s*new_tag\s*=\s*"v1"\s*new_sqlite_classes\s*=\s*\["Counters"\]/);
  const wrangler = repo("apps/site/wrangler.toml");
  assert.match(wrangler, /\[\[durable_objects\.bindings\]\]\nname = "COUNTERS"\nclass_name = "Counters"/);
  assert.match(wrangler, /\[\[migrations\]\]\ntag = "v1"\nnew_sqlite_classes = \["Counters"\]/);
});
