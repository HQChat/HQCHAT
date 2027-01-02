// A limit read from the environment. A value that is not a positive whole
// number must stop the program at its start: read as a number without a
// check it becomes NaN, every comparison with NaN is false, and a limit that
// compares false either never applies or refuses everyone.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";
import { positive } from "../../src/server/limits";

test("an unset or empty setting is the default", () => {
  assert.equal(positive({}, "X", 20), 20);
  assert.equal(positive({ X: "" }, "X", 20), 20);
});

test("a positive whole number is taken as written", () => {
  assert.equal(positive({ X: "1" }, "X", 20), 1);
  assert.equal(positive({ X: "2000" }, "X", 20), 2000);
});

test("anything else is an error that names the setting", () => {
  for (const bad of ["0", "-1", "abc", "20x", "1.5", "1e3", " 20", "NaN", "Infinity", "99999999999999999999"]) {
    assert.throws(() => positive({ X: bad }, "X", 20), /X must be a positive integer/, JSON.stringify(bad));
  }
});

// Each module reads its limits when it is loaded, so a bad value is met
// before the server listens. One process per case, since the error is the
// module failing to load.
const MODULES = ["api", "auth", "push", "watch", "db/prekeys", "db/pg"];
const SETTINGS: Record<string, string[]> = {
  api: ["PREKEY_UPLOADS_PER_DAY", "PREKEY_CLAIMS_PER_HOUR", "FRIEND_CAP", "INVITES_PER_DAY", "REPORTS_PER_DAY"],
  auth: [
    "AUTH_INIT_IP_LIMIT",
    "AUTH_INIT_PK_LIMIT",
    "AUTH_INIT_PK_ALERT",
    "AUTH_VERIFY_IP_LIMIT",
    "AUTH_VERIFY_FAILURE_ALERT",
  ],
  push: ["PUSH_WAKE_INTERVAL_MS"],
  watch: ["BROKER_WATCH_INTERVAL_MS", "BROKER_WATCH_REALERT_MS", "PG_SWEEP_INTERVAL_MS", "USAGE_PEAK_SAMPLE_MS"],
  "db/prekeys": ["PREKEY_ONETIME_TOTAL_MAX"],
  "db/pg": ["PG_POOL_MAX"],
};

function load(module: string, env: Record<string, string>): { code: number; out: string } {
  const file = path.join(__dirname, "..", "..", "src", "server", `${module}.ts`);
  const r = spawnSync(process.execPath, ["--import", "tsx", "-e", `require(${JSON.stringify(file)})`], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HQCHAT_NODE: process.env.HQCHAT_NODE ?? "",
      DATABASE_URL: "postgres://x@localhost/x",
      ...env,
    },
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

for (const module of MODULES) {
  test(`${module} loads with its defaults and refuses a setting that is no number`, () => {
    const plain = load(module, {});
    assert.equal(plain.code, 0, plain.out);
    for (const name of SETTINGS[module] ?? []) {
      const typo = load(module, { [name]: "2o" });
      assert.notEqual(typo.code, 0, `${name}=2o was accepted`);
      assert.match(typo.out, new RegExp(`${name} must be a positive integer`));
    }
  });
}
