// What the core client does with what the core returns (src/core-client.ts):
// which handler a message goes to, and how many bytes a command put on the
// wire.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreEffect, CoreMessage } from "../../src/core";
import { dialOf, inboxOf, wireBytes } from "../../src/core-client";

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

test("a link is opened where the core says, unless the stack names another place for it", () => {
  const tcp = { transport: "tcp", host: "203.0.113.7", port: 443 } as CoreEffect;
  assert.deepEqual(dialOf(tcp, {}), { kind: "tcp", host: "203.0.113.7", port: 443 });
  assert.deepEqual(dialOf(tcp, { tcpVia: { host: "127.0.0.1", port: 9 }, wssUrl: "ws://x/mqtt" }), {
    kind: "tcp",
    host: "127.0.0.1",
    port: 9,
  });

  // The broker's WebSocket is at /mqtt; any other path is the gateway's.
  const broker = { transport: "wss", url: "wss://chat.example/mqtt" } as CoreEffect;
  const sealed = { transport: "wss", url: "wss://chat.example/hqn" } as CoreEffect;
  const stack = { wssUrl: "ws://127.0.0.1:8083/mqtt", sealedWsUrl: "ws://127.0.0.1:8084/hqn" };
  assert.deepEqual(dialOf(broker, {}), { kind: "ws", url: "wss://chat.example/mqtt" });
  assert.deepEqual(dialOf(sealed, {}), { kind: "ws", url: "wss://chat.example/hqn" });
  assert.deepEqual(dialOf(broker, stack), { kind: "ws", url: stack.wssUrl });
  assert.deepEqual(dialOf(sealed, stack), { kind: "ws", url: stack.sealedWsUrl });
  // Each override stands for its own WebSocket only.
  assert.deepEqual(dialOf(sealed, { wssUrl: stack.wssUrl }), { kind: "ws", url: "wss://chat.example/hqn" });
  assert.deepEqual(dialOf(broker, { sealedWsUrl: stack.sealedWsUrl }), { kind: "ws", url: "wss://chat.example/mqtt" });
});
