// `hqcat-ops check-media`: the verdict an operator reads after a deployment.
// A check that says "works" when files cannot be sent is worse than none.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Answer, check, type Request } from "../../scripts/check-media";
import type { MediaConfig } from "../../src/server/media";
import { FakeR2 } from "../helpers/fake-r2";

const CONFIG: MediaConfig = {
  r2: {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "hqchat-media",
    accessKeyId: "key",
    secretAccessKey: "secret",
  },
  publicBase: "https://media.example",
  maxBytes: 64 * 1024 * 1024,
  uploadsPerDay: 300,
  bytesPerDay: 2 * 1024 * 1024 * 1024,
  uploadUrlSeconds: 900,
  deleteAttemptsPerHour: 20,
};

async function run(send: (r2: FakeR2, req: Request) => Promise<Answer>) {
  const r2 = new FakeR2(CONFIG.r2.secretAccessKey, CONFIG.publicBase);
  const said: string[] = [];
  const ok = await check(CONFIG, { send: (req) => send(r2, req), remove: r2.remove, say: (l) => said.push(l) });
  return { ok, said, r2 };
}

test("the check passes against R2 and leaves nothing in the bucket", async () => {
  const { ok, said, r2 } = await run((r2, req) => r2.send(req));
  assert.ok(ok, said.join("\n"));
  assert.ok(said.every((l) => l.startsWith("ok")));
  assert.equal(r2.objects.size, 0);
});

test("the check fails, and says R2's reason, when the upload is refused", async () => {
  const { ok, said } = await run(async (r2, req) =>
    req.method === "PUT"
      ? { status: 403, code: "SignatureDoesNotMatch", headers: {}, body: Buffer.alloc(0) }
      : r2.send(req),
  );
  assert.equal(ok, false);
  assert.match(said[0]!, /^FAIL .*403 SignatureDoesNotMatch/);
});

test("the check fails when the bucket takes bytes the slot did not sign", async () => {
  const { ok, said, r2 } = await run(async (r2, req) => {
    if (req.method !== "PUT") return r2.send(req);
    const answer = await r2.send(req);
    return answer.code === "XAmzContentSHA256Mismatch" ? { status: 200, headers: {}, body: answer.body } : answer;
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
