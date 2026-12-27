// `hqcat-ops check-media`: the verdict an operator reads after a deployment.
// A check that says "works" when files cannot be sent is worse than none.

import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type Answer, check, main, type Request, reason, send } from "../../scripts/check-media";
import { MEDIA, type MediaConfig } from "../../src/server/media";
import { FakeR2 } from "../helpers/fake-r2";

const CONFIG: MediaConfig = {
  r2: {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "hqchat-media",
    accessKeyId: "key",
    secretAccessKey: "secret",
  },
  publicBase: "https://media.example",
  uploadKey: Buffer.alloc(32, 3),
  maxBytes: 64 * 1024 * 1024,
  uploadsPerDay: 300,
  bytesPerDay: 2 * 1024 * 1024 * 1024,
  uploadUrlSeconds: 900,
  deleteAttemptsPerHour: 20,
};

async function run(send: (r2: FakeR2, req: Request) => Promise<Answer>) {
  const r2 = new FakeR2(CONFIG.uploadKey, CONFIG.publicBase);
  const said: string[] = [];
  const ok = await check(CONFIG, { send: (req) => send(r2, req), remove: r2.remove, say: (l) => said.push(l) });
  return { ok, said, r2 };
}

test("the check passes against the media domain and leaves nothing in the bucket", async () => {
  const { ok, said, r2 } = await run((r2, req) => r2.send(req));
  assert.ok(ok, said.join("\n"));
  assert.ok(said.every((l) => l.startsWith("ok")));
  assert.equal(r2.objects.size, 0);
});

test("the check fails, and says the host's reason, when the upload is refused", async () => {
  const { ok, said } = await run(async (r2, req) =>
    req.method === "PUT" ? r2.send({ ...req, url: `${req.url}0` }) : r2.send(req),
  );
  assert.equal(ok, false);
  assert.match(said[0]!, /^FAIL .*403 signature/);
});

test("the check fails when the bucket takes bytes the slot did not sign", async () => {
  const { ok, said, r2 } = await run(async (r2, req) => {
    if (req.method !== "PUT") return r2.send(req);
    const answer = await r2.send(req);
    return answer.code === "refused" ? { status: 200, headers: {}, body: Buffer.alloc(0) } : answer;
  });
  assert.equal(ok, false);
  assert.ok(said.some((l) => /^FAIL .*other bytes/.test(l)));
  assert.equal(r2.objects.size, 0);
});

test("the check fails when the public domain does not serve the blob", async () => {
  const { ok, said } = await run(async (r2, req) =>
    req.method === "GET" ? { status: 403, headers: {}, body: Buffer.alloc(0) } : r2.send(req),
  );
  assert.equal(ok, false);
  assert.ok(said.some((l) => /^FAIL .*read back/.test(l)));
});

test("a refusal's reason is the upload host's word or R2's error code, and never a page of text", () => {
  assert.equal(reason("text/plain", Buffer.from("expired")), "expired");
  assert.equal(reason("text/plain;charset=UTF-8", Buffer.from("not found")), "not found");
  assert.equal(reason("text/plain", Buffer.from("<html>blocked</html>")), undefined);
  assert.equal(reason("text/plain", Buffer.alloc(0)), undefined);
  assert.equal(reason("application/xml", Buffer.from("<Error><Code>NoSuchKey</Code></Error>")), "NoSuchKey");
  assert.equal(reason(undefined, Buffer.from("<Error><Code>AccessDenied</Code></Error>")), "AccessDenied");
  assert.equal(reason(undefined, Buffer.from("gateway timeout")), undefined);
});

test("a request goes out with the slot's headers and body, and a refusal comes back with its reason", async () => {
  const seen: { method: string | undefined; length: string | undefined; body: Buffer }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, length: req.headers["content-length"], body: Buffer.concat(chunks) });
      if (req.method === "PUT") res.writeHead(403, { "content-type": "text/plain" }).end("signature");
      else res.writeHead(200, { "content-range": "bytes 0-3/4" }).end("blob");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const body = Buffer.from("sealed bytes");
    const refused = await send(
      { method: "PUT", url: `${base}/up/x`, headers: { "content-length": String(body.length) }, body },
      http.request,
    );
    assert.equal(refused.status, 403);
    assert.equal(refused.code, "signature");
    assert.deepEqual(seen[0], { method: "PUT", length: String(body.length), body });
    const read = await send({ method: "GET", url: `${base}/x`, headers: {} }, http.request);
    assert.equal(read.status, 200);
    assert.equal(read.code, undefined);
    assert.equal(read.headers["content-range"], "bytes 0-3/4");
    assert.equal(read.body.toString(), "blob");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("on a deployment without media the check says so and fails", async (t) => {
  const said = t.mock.method(console, "log", () => {});
  const [config, exitCode] = [MEDIA.config, process.exitCode];
  MEDIA.config = null;
  try {
    await main();
    assert.equal(process.exitCode, 1);
    assert.match(String(said.mock.calls[0]?.arguments[0]), /Media is off .* no MEDIA_\* settings/);
  } finally {
    MEDIA.config = config;
    process.exitCode = exitCode;
  }
});
