// The broker's authorisation hook, for what needs no database.
//
// The broker decides almost every request from its own rule file and asks
// here only about a publish into somebody else's inbox (infra/emqx/acl.conf).
// Whatever else reaches the hook is refused, and refused with a 200: to EMQX
// any other status means "no opinion", not "no".

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { createAuthHandler } from "../../src/server/auth";
import { call } from "../helpers/http";

const id = () => crypto.randomBytes(32).toString("hex");
const inbox = (owner: string) => `u/${owner}/inbox`;

const reached: string[][] = [];
const handler = createAuthHandler({
  canReach: async (a, b) => {
    reached.push([a, b]);
    return true;
  },
});
const authz = (body: unknown) => call(handler, "POST", "/mqtt/authz", { body });

test("a publish into an inbox is decided by whether the sender reaches its owner", async () => {
  const [sender, owner] = [id(), id()];
  const r = await authz({ clientid: sender, topic: inbox(owner), action: "publish" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { result: "allow" });
  assert.deepEqual(reached.at(-1), [sender, owner]);
});

test("anything that is not a publish into an inbox is refused without a lookup", async () => {
  const [sender, owner] = [id(), id()];
  const before = reached.length;
  for (const body of [
    {},
    { clientid: sender, topic: inbox(owner), action: "subscribe" },
    { clientid: sender, topic: inbox(owner) },
    { clientid: sender, topic: `u/${owner}/graph`, action: "publish" },
    { clientid: sender, topic: `u/${owner}/inbox/x`, action: "publish" },
    { clientid: sender, topic: `x/${owner}/inbox`, action: "publish" },
    { clientid: sender, topic: `u/${owner.toUpperCase()}/inbox`, action: "publish" },
    { clientid: sender, topic: "u/short/inbox", action: "publish" },
    { clientid: sender, topic: "a/b/c", action: "publish" },
    { clientid: "svc-internal", topic: inbox(owner), action: "publish" },
    { clientid: sender.toUpperCase(), topic: inbox(owner), action: "publish" },
    { clientid: 7, topic: inbox(owner), action: "publish" },
  ]) {
    const r = await authz(body);
    assert.equal(r.status, 200, "EMQX needs a 200 even to be told no");
    assert.deepEqual(r.body, { result: "deny" }, JSON.stringify(body));
  }
  assert.equal(reached.length, before, "a request of the wrong shape cost a lookup");
});

test("a lookup that fails is an error, never an answer", async () => {
  const failing = createAuthHandler({
    canReach: async () => {
      throw new Error("the database is away");
    },
  });
  const r = await call(failing, "POST", "/mqtt/authz", {
    body: { clientid: id(), topic: inbox(id()), action: "publish" },
  });
  assert.equal(r.status, 500, "the broker reads a 200 as a decision");
  assert.equal(r.body.result, undefined);
});

test("one client's lookups in a minute are capped, and the cap is its own", async () => {
  let lookups = 0;
  const capped = createAuthHandler({
    inboxChecksPerMinute: 3,
    canReach: async () => {
      lookups++;
      return true;
    },
  });
  const ask = (sender: string) =>
    call(capped, "POST", "/mqtt/authz", { body: { clientid: sender, topic: inbox(id()), action: "publish" } });
  const [busy, quiet] = [id(), id()];
  const answers: string[] = [];
  for (let i = 0; i < 5; i++) answers.push((await ask(busy)).body.result);
  assert.deepEqual(answers, ["allow", "allow", "allow", "deny", "deny"]);
  assert.equal(lookups, 3, "a refused request still reached the database");
  assert.equal((await ask(quiet)).body.result, "allow", "one client spent another's allowance");
});

test("the hook answers only a POST", async () => {
  const r = await call(handler, "GET", "/mqtt/authz");
  assert.equal(r.status, 404);
});
