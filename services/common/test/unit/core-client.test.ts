// What the core client does with what the core returns (src/core-client.ts):
// which handler a message goes to, and how many bytes a command put on the
// wire.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreEffect, CoreMessage } from "../../src/core";
import { inboxOf, wireBytes } from "../../src/core-client";

const message = (over: Partial<CoreMessage>): CoreMessage => ({
  msgId: "m",
  peer: "p",
  outgoing: false,
  text: "hi",
  at: 1,
  ...over,
});

test("a group's message never goes to the handler for a friend's", () => {
  assert.equal(inboxOf(message({})), "friend");
  assert.equal(inboxOf(message({ group: null })), "friend");
  assert.equal(inboxOf(message({ group: "g" })), "group");
  assert.equal(inboxOf(message({ outgoing: true })), null);
  assert.equal(inboxOf(message({ outgoing: true, group: "g" })), null);
});

test("the bytes a command wrote are the bodies of its writes, and nothing else", () => {
  const effects = [
    { kind: "write", conn: 1, body: Buffer.alloc(700) },
    { kind: "http", body: Buffer.alloc(9_000) },
    { kind: "write", conn: 1, body: Buffer.alloc(300) },
    { kind: "write", conn: 1 },
    { kind: "messageAdded" },
  ] as CoreEffect[];
  assert.equal(wireBytes(effects), 1_000);
  assert.equal(wireBytes([]), 0);
});
