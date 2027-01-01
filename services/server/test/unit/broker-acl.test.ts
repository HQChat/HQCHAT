// The broker's rule file and the one question it leaves to the auth service.
//
// The file is read top to bottom and the first rule that matches decides. A
// request no rule matches goes to the next source, the auth service's hook, so
// what the file leaves unmatched is a choice: a publish into somebody else's
// inbox and nothing a client could use otherwise. The scenarios ask a real
// broker; these checks catch an edit that would change what is left over.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

const dir = path.join(__dirname, "../../../../infra/emqx");
const rules = fs
  .readFileSync(path.join(dir, "acl.conf"), "utf8")
  .replace(/^%%.*$/gm, "")
  .split(/\.\s*$/m)
  .map((r) => r.replace(/\s+/g, " ").trim())
  .filter(Boolean);
const conf = fs.readFileSync(path.join(dir, "emqx.conf"), "utf8");

test("no rule decides for every request, which would end the list before the hook", () => {
  assert.deepEqual(
    rules.filter((r) => /^\{(allow|deny), all\}$/.test(r)),
    [],
  );
});

test("the only inbox a rule allows is the client's own", () => {
  const allowing = rules.filter((r) => r.startsWith("{allow") && r.includes("/inbox"));
  assert.ok(allowing.length > 0);
  for (const rule of allowing) {
    for (const inbox of rule.match(/"u\/[^"]*\/inbox"/g) ?? []) {
      assert.match(inbox, /^"u\/\$\{clientid\}\/inbox"$/, `${rule} names an inbox that is not the client's own`);
    }
  }
});

test("every subscription and every retained publish the rules do not allow is refused in the file", () => {
  assert.ok(rules.includes('{deny, all, subscribe, ["#", "$SYS/#"]}'));
  assert.ok(rules.includes('{deny, all, {publish, [{retain, true}]}, ["#", "$SYS/#"]}'));
});

test("a lane is named by its number, with no wildcard in its place", () => {
  for (const rule of rules.filter((r) => r.startsWith("{allow"))) {
    assert.doesNotMatch(rule, /"(cv|hs)\/\+\/\+"/, rule);
  }
});

test("the broker asks the file first, then the auth service, and refuses with no answer", () => {
  const block = conf.slice(conf.indexOf("\nauthorization {"), conf.indexOf("\ndashboard {"));
  assert.match(block, /no_match = deny/);
  assert.match(block, /deny_action = ignore/);
  assert.match(block, /cache \{ enable = false \}/);
  const file = block.indexOf("type = file");
  const hook = block.indexOf("type = http");
  assert.ok(file > 0 && hook > file, "the file is the first source and the hook the second");
  assert.match(block, /url = "@AUTH_URL@\/mqtt\/authz"/);
  for (const field of ["clientid", "topic", "action"]) {
    assert.match(block, new RegExp(`${field} = "\\$\\{${field}\\}"`), `the hook is sent the ${field}`);
  }
});
