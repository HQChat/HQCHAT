import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ApiError, requestJson } from "../reference/client/http";

/** A server that counts its connections and answers each request with [answer]. */
async function serve(answer: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  let connections = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => answer(req, body, res));
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, connections: () => connections, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("every request goes out on a connection of its own, never one the server may be closing", async () => {
  const s = await serve((_req, _body, res) => res.end("{}"));
  try {
    await requestJson(`${s.url}/auth/init`, { method: "POST", body: {} });
    await requestJson(`${s.url}/auth/verify`, { method: "POST", body: {} });
    await requestJson(`${s.url}/health`);
    assert.equal(s.connections(), 3);
  } finally {
    await s.close();
  }
});

test("a JSON body and bearer go out, and the answer comes back parsed", async () => {
  const s = await serve((req, body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({ got: JSON.parse(body), auth: req.headers.authorization, type: req.headers["content-type"] }),
    );
  });
  try {
    const r = await requestJson<{ got: unknown; auth: string; type: string }>(`${s.url}/x`, {
      method: "POST",
      body: { name: "é" },
      bearer: "t0k",
    });
    assert.deepEqual(r, { got: { name: "é" }, auth: "Bearer t0k", type: "application/json" });
  } finally {
    await s.close();
  }
});

test("a refusal is an ApiError with its status and code", async () => {
  const s = await serve((_req, _body, res) => {
    res.statusCode = 409;
    res.end(JSON.stringify({ error: "TAKEN" }));
  });
  try {
    await assert.rejects(requestJson(`${s.url}/auth/init`, { method: "POST", body: {} }), (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 409);
      assert.equal(e.code, "TAKEN");
      return true;
    });
  } finally {
    await s.close();
  }
});

test("a request that never reaches a server names its route and socket error", async () => {
  const s = await serve(() => {});
  await s.close();
  await assert.rejects(
    requestJson(`${s.url}/auth/init`, { method: "POST", body: {} }),
    /^Error: POST \/auth\/init: ECONNREFUSED$/,
  );
});
