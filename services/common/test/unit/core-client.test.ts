// What the core client does with what the core returns (src/core-client.ts):
// which handler a message goes to, how many bytes a command put on the wire,
// and how a body of the hide carrier is posted.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CoreEffect, CoreMessage, Engine } from "../../src/core";
import { CoreClient, dialOf, inboxOf, postBody, wireBytes } from "../../src/core-client";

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

// ── Hide mode: bodies posted to the carrier ─────────────────────────────────

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };

/** A server that records each request and answers as `answer` says; null never answers. */
async function carrier(answer: (seen: Seen) => { status: number; body: Buffer } | null) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const one = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(one);
      const a = answer(one);
      if (a) res.writeHead(a.status, { "content-type": "application/octet-stream" }).end(a.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { seen, url, close };
}

test("a hide body is posted as bytes, with nothing that names the client, and its answer comes back whole", async () => {
  const answer = crypto.randomBytes(3_000);
  const c = await carrier(() => ({ status: 200, body: answer }));
  try {
    const body = crypto.randomBytes(16_384);
    const got = await postBody(`${c.url}/sync`, body, 5_000);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, answer);
    assert.equal(c.seen.length, 1);
    const one = c.seen[0]!;
    assert.equal(one.method, "POST");
    assert.equal(one.url, "/sync");
    assert.deepEqual(one.body, body);
    assert.equal(one.headers["content-type"], "application/octet-stream");
    assert.equal(one.headers.authorization, undefined);
    assert.equal(one.headers.cookie, undefined);
  } finally {
    c.close();
  }
});

test("a refusal comes back with its status and body, for the engine to read", async () => {
  const c = await carrier(() => ({ status: 404, body: Buffer.from('{"error":"not found"}') }));
  try {
    const got = await postBody(`${c.url}/sync`, Buffer.alloc(1_024), 5_000);
    assert.equal(got.status, 404);
    assert.equal(got.body.toString(), '{"error":"not found"}');
  } finally {
    c.close();
  }
});

test("no answer within the time the engine gave, or no server at all, is status 0", async () => {
  const c = await carrier(() => null);
  try {
    const started = Date.now();
    const got = await postBody(`${c.url}/sync`, Buffer.alloc(1_024), 80);
    assert.deepEqual(got, { status: 0, body: Buffer.alloc(0) });
    assert.ok(Date.now() - started < 2_000);
  } finally {
    c.close();
  }
  // The port is closed now.
  assert.deepEqual(await postBody(`${c.url}/sync`, Buffer.alloc(1_024), 2_000), { status: 0, body: Buffer.alloc(0) });
});

/** A client on `serverUrl` whose engine records what it is handed back. */
function watched(serverUrl: string, stack: { hideVia?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-carry-"));
  const client = new CoreClient({ serverUrl, profileId: "carry", dir, hide: true, ...stack });
  const handed: { req: number; status: number; body: Buffer }[] = [];
  const engine = client.engine as unknown as { onHttp: Engine["onHttp"] };
  const real = engine.onHttp.bind(client.engine);
  engine.onHttp = (req, status, body, now) => {
    handed.push({ req, status, body });
    return real(req, status, body, now);
  };
  const carryOut = (e: CoreEffect) => (client as unknown as { carryOut(e: CoreEffect): void }).carryOut(e);
  const until = async (n: number) => {
    for (let i = 0; i < 400 && handed.length < n; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(handed.length, n);
  };
  const end = () => {
    client.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { client, handed, carryOut, until, end };
}

test("the client carries a body the engine asks for and hands the answer back under the same number", async () => {
  const answer = crypto.randomBytes(1_024);
  const c = await carrier(() => ({ status: 200, body: answer }));
  const w = watched(c.url);
  try {
    const body = crypto.randomBytes(2_048);
    w.carryOut({ kind: "carry", req: 41, path: "/sync", body, waitMs: 5_000 });
    await w.until(1);
    assert.deepEqual(w.handed[0], { req: 41, status: 200, body: answer });
    assert.deepEqual(c.seen[0]?.body, body);
    assert.equal(c.seen[0]?.url, "/sync");

    // An effect with no body or wait still leaves, empty, under the default bound.
    w.carryOut({ kind: "carry", req: 42, path: "/sync" });
    await w.until(2);
    assert.equal(w.handed[1]?.req, 42);
    assert.equal(c.seen[1]?.body.length, 0);
  } finally {
    w.end();
    c.close();
  }
});

test("a stack with no web server names where hide bodies go, and the path stays the engine's", async () => {
  const answer = crypto.randomBytes(512);
  const c = await carrier(() => ({ status: 200, body: answer }));
  // The API is somewhere nothing listens: only the place named can answer.
  const w = watched("http://127.0.0.1:1", { hideVia: c.url });
  try {
    w.carryOut({ kind: "carry", req: 7, path: "/sync", body: Buffer.alloc(1_024), waitMs: 5_000 });
    await w.until(1);
    assert.deepEqual(w.handed[0], { req: 7, status: 200, body: answer });
    assert.equal(c.seen[0]?.url, "/sync");
  } finally {
    w.end();
    c.close();
  }
});

test("a client without a network carries nothing and says so to the engine", async () => {
  const c = await carrier(() => ({ status: 200, body: Buffer.alloc(0) }));
  const w = watched(c.url);
  try {
    w.client.setReachable(false);
    w.carryOut({ kind: "carry", req: 7, path: "/sync", body: Buffer.alloc(1_024), waitMs: 5_000 });
    await w.until(1);
    assert.deepEqual(w.handed[0], { req: 7, status: 0, body: Buffer.alloc(0) });
    assert.equal(c.seen.length, 0);
  } finally {
    w.end();
    c.close();
  }
});
