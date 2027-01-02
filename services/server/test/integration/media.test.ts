// Media upload slots and deletes, driven through the real handler against
// Postgres. R2 itself is replaced: the signing is checked in r2-sign.test.ts.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { createApiHandler } from "../../src/server/api";
import { DB } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { MEDIA, type MediaConfig } from "../../src/server/media";
import { call as request } from "../helpers/http";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);
test.after(closePg);

const call = (method: string, path: string, opts: { body?: unknown; token?: string } = {}) =>
  request(createApiHandler(), method, path, opts);

const CONFIG: MediaConfig = {
  r2: {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "hqchat-media",
    accessKeyId: "key",
    secretAccessKey: "secret",
  },
  publicBase: "https://media.example",
  uploadKey: Buffer.alloc(32, 9),
  maxBytes: 1_000_000,
  uploadsPerDay: 5,
  bytesPerDay: 3_000_000,
  uploadUrlSeconds: 900,
  deleteAttemptsPerHour: 3,
};

/** The keys R2 was asked to delete, and whether it should fail. */
const deleted: string[] = [];
let r2Fails = false;
MEDIA.deleteObject = async (_config, key) => {
  if (r2Fails) return false;
  deleted.push(key);
  return true;
};

test.beforeEach(() => {
  MEDIA.config = { ...CONFIG };
  deleted.length = 0;
  r2Fails = false;
});

async function user() {
  const id = crypto.randomBytes(32).toString("hex");
  return { id, token: await DB.mintSessionToken(id) };
}

const sha = () => crypto.randomBytes(32).toString("hex");

async function slot(token: string, size = 5000) {
  const r = await call("POST", "/media/upload", { token, body: { size, sha256: sha() } });
  assert.equal(r.status, 200, r.text);
  return r.body as { blobId: string; deleteToken: string; upload: { url: string }; download: string };
}

// --- upload slots ------------------------------------------------------------

test("POST /media/upload needs a session", async () => {
  const r = await call("POST", "/media/upload", { body: { size: 100, sha256: sha() } });
  assert.equal(r.status, 401);
});

test("POST /media/upload says media is off when the deployment has no bucket", async () => {
  MEDIA.config = null;
  const { token } = await user();
  const r = await call("POST", "/media/upload", { token, body: { size: 100, sha256: sha() } });
  assert.equal(r.status, 503);
  assert.equal(r.body.error, "MEDIA_DISABLED");
});

test("an upload slot names a fresh random blob, logs it, and keeps only the delete token's hash", async () => {
  const { id, token } = await user();
  const hash = sha();
  const r = await call("POST", "/media/upload", { token, body: { size: 4321, sha256: hash } });
  assert.equal(r.status, 200, r.text);
  const { blobId, deleteToken, upload, download } = r.body;
  assert.match(blobId, /^[0-9a-f]{64}$/);
  assert.match(deleteToken, /^[0-9a-f]{64}$/);
  assert.equal(download, `https://media.example/${blobId}`);
  assert.equal(upload.method, "PUT");
  assert.equal(new URL(upload.url).origin, "https://media.example");
  assert.equal(new URL(upload.url).pathname, `/up/${blobId}`);
  assert.equal(upload.headers["content-length"], "4321");
  assert.equal(upload.headers["x-amz-content-sha256"], hash);
  assert.equal(upload.headers["if-none-match"], "*");

  const row = (await q("SELECT * FROM media_uploads WHERE blob_id = $1", [blobId])).rows[0]!;
  assert.equal(row.uploader_id, id);
  assert.equal(row.sha256, hash);
  assert.equal(Number(row.size), 4321);
  assert.deepEqual(row.delete_hash, crypto.createHash("sha256").update(Buffer.from(deleteToken, "hex")).digest());
  assert.equal(row.deleted_at, null);
  const all = JSON.stringify(row);
  assert.ok(!all.includes(deleteToken), "the delete token is not stored");

  const again = await slot(token);
  assert.notEqual(again.blobId, blobId);
});

test("an upload slot refuses a size or hash it cannot sign", async () => {
  const { token } = await user();
  for (const body of [
    { size: 0, sha256: sha() },
    { size: 68, sha256: sha() },
    { size: CONFIG.maxBytes + 1, sha256: sha() },
    { size: 10.5, sha256: sha() },
    { size: "100", sha256: sha() },
    { size: 100, sha256: "nothex" },
    { size: 100 },
  ]) {
    const r = await call("POST", "/media/upload", { token, body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("uploads are capped per account per day, by count and by bytes", async () => {
  const a = await user();
  for (let i = 0; i < CONFIG.uploadsPerDay; i++) await slot(a.token, 100);
  const r = await call("POST", "/media/upload", { token: a.token, body: { size: 100, sha256: sha() } });
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "RATE_LIMITED");

  const b = await user();
  await slot(b.token, 1_000_000);
  await slot(b.token, 1_000_000);
  await slot(b.token, 1_000_000);
  const over = await call("POST", "/media/upload", { token: b.token, body: { size: 100, sha256: sha() } });
  assert.equal(over.status, 429);
});

test("upload requests sent together cannot pass the daily caps together", async () => {
  const ask = (token: string, size: number) => call("POST", "/media/upload", { token, body: { size, sha256: sha() } });
  const a = await user();
  const byCount = await Promise.all(Array.from({ length: 3 * CONFIG.uploadsPerDay }, () => ask(a.token, 100)));
  assert.deepEqual(
    byCount.map((r) => r.status).sort((x, y) => x - y),
    [...Array(CONFIG.uploadsPerDay).fill(200), ...Array(2 * CONFIG.uploadsPerDay).fill(429)],
  );

  const b = await user();
  const byBytes = await Promise.all(Array.from({ length: 4 }, () => ask(b.token, 1_000_000)));
  assert.equal(byBytes.filter((r) => r.status === 200).length, 3, "3 MB a day at 1 MB each");
  const logged = await q("SELECT count(*)::int AS n FROM media_uploads WHERE uploader_id = $1", [b.id]);
  assert.equal(logged.rows[0]?.n, 3, "a refused slot is not logged");
});

// --- deletes -----------------------------------------------------------------

test("the delete token deletes the blob without a session, and again when asked again", async () => {
  const { token } = await user();
  const s = await slot(token);
  const r = await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: s.deleteToken } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(deleted, [s.blobId]);
  const row = (await q("SELECT deleted_at FROM media_uploads WHERE blob_id = $1", [s.blobId])).rows[0]!;
  assert.ok(row.deleted_at, "marked deleted; the log row stays for the report window");

  // The slot's URL is good for a while yet: the same bytes can be stored
  // again under the id, so the token has to remove them again.
  const again = await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: s.deleteToken } });
  assert.equal(again.status, 200);
  assert.deepEqual(deleted, [s.blobId, s.blobId], "the storage is asked each time");
  const after = (await q("SELECT deleted_at FROM media_uploads WHERE blob_id = $1", [s.blobId])).rows[0]!;
  assert.deepEqual(after.deleted_at, row.deleted_at, "the first deletion's time stays");
});

test("a wrong token and an unknown blob look the same, and R2 is not touched", async () => {
  const { token } = await user();
  const s = await slot(token);
  const wrong = await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: sha() } });
  const unknown = await call("POST", "/media/delete", { body: { blobId: sha(), deleteToken: sha() } });
  assert.equal(wrong.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepEqual(wrong.body, unknown.body);
  assert.deepEqual(deleted, []);
});

test("delete attempts on one blob are capped", async () => {
  const { token } = await user();
  const s = await slot(token);
  for (let i = 0; i < CONFIG.deleteAttemptsPerHour; i++) {
    await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: sha() } });
  }
  const r = await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: s.deleteToken } });
  assert.equal(r.status, 429);
  assert.deepEqual(deleted, []);
});

test("a delete R2 refuses is reported and can be tried again", async () => {
  const { token } = await user();
  const s = await slot(token);
  r2Fails = true;
  const r = await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: s.deleteToken } });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "STORAGE_UNAVAILABLE");
  const row = (await q("SELECT deleted_at FROM media_uploads WHERE blob_id = $1", [s.blobId])).rows[0]!;
  assert.equal(row.deleted_at, null);
  r2Fails = false;
  const retry = await call("POST", "/media/delete", { body: { blobId: s.blobId, deleteToken: s.deleteToken } });
  assert.equal(retry.status, 200);
});

test("a malformed delete is a 400", async () => {
  for (const body of [{}, { blobId: "x", deleteToken: sha() }, { blobId: sha(), deleteToken: 5 }]) {
    const r = await call("POST", "/media/delete", { body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("the upload log lapses with the report window", async () => {
  const { token } = await user();
  const s = await slot(token);
  await q("UPDATE media_uploads SET expires_at = now() - interval '1 second' WHERE blob_id = $1", [s.blobId]);
  const { sweepExpired } = await import("../../src/server/db/pg.js");
  const removed = await sweepExpired();
  assert.ok((removed.media_uploads ?? 0) >= 1);
  assert.equal((await q("SELECT 1 FROM media_uploads WHERE blob_id = $1", [s.blobId])).rowCount, 0);
});
