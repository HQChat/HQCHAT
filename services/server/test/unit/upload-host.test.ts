// An upload slot and the host that takes it: the server signs a PUT to the
// media domain, the Worker there (infra/workers/media-upload.mjs) checks the
// signature and writes the bucket. The Worker under test is the file that is
// deployed; the bucket behind it is the fake in test/helpers/fake-r2.ts.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { uploadRequest } from "../../src/server/upload-host";
import { FakeR2, type FakeRequest } from "../helpers/fake-r2";

const BASE = "https://media.example";
const KEY = Buffer.alloc(32, 7);
const BLOB_ID = "ab".repeat(32);
const BODY = crypto.randomBytes(4096);
const sha256Hex = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

const slot = (over: Partial<{ blobId: string; size: number; sha256: string; now: Date; key: Buffer }> = {}) =>
  uploadRequest(
    { base: BASE, key: over.key ?? KEY },
    {
      blobId: over.blobId ?? BLOB_ID,
      size: over.size ?? BODY.length,
      sha256: over.sha256 ?? sha256Hex(BODY),
      expiresSeconds: 900,
      now: over.now ?? new Date(),
    },
  );
const put = (s: { url: string; headers: Record<string, string> }, body = BODY): FakeRequest => ({
  method: "PUT",
  url: s.url,
  headers: s.headers,
  body,
});
const host = () => new FakeR2(KEY, BASE);

test("a slot is a PUT to the media domain itself, with nothing but the headers released apps accept", () => {
  const now = new Date("2026-12-27T10:00:00Z");
  const s = slot({ now });
  const url = new URL(s.url);
  assert.equal(s.method, "PUT");
  assert.equal(url.origin, BASE);
  assert.equal(url.pathname, `/up/${BLOB_ID}`);
  assert.equal(url.searchParams.get("e"), String(now.getTime() / 1000 + 900));
  assert.match(url.searchParams.get("t") ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual([...url.searchParams.keys()], ["e", "t"]);
  // core/hqchat-engine/src/media.rs refuses a slot with any other header.
  assert.deepEqual(s.headers, {
    "cache-control": "private, no-store",
    "content-disposition": "attachment",
    "content-length": String(BODY.length),
    "content-type": "application/octet-stream",
    "if-none-match": "*",
    "x-amz-content-sha256": sha256Hex(BODY),
  });
});

test("another blob, length, hash, expiry or key gives another signature", () => {
  const now = new Date("2026-12-27T10:00:00Z");
  const t = (s: { url: string }) => new URL(s.url).searchParams.get("t");
  const base = t(slot({ now }));
  assert.equal(t(slot({ now })), base);
  assert.notEqual(t(slot({ now, blobId: "cd".repeat(32) })), base);
  assert.notEqual(t(slot({ now, size: BODY.length + 1 })), base);
  assert.notEqual(t(slot({ now, sha256: "00".repeat(32) })), base);
  assert.notEqual(t(slot({ now: new Date(now.getTime() + 1000) })), base);
  assert.notEqual(t(slot({ now, key: Buffer.alloc(32, 8) })), base);
});

test("a slot is refused for a key that is not a blob id", () => {
  assert.throws(() => slot({ blobId: "../etc" }), /64 hex/);
  assert.throws(() => slot({ blobId: "AB".repeat(32) }), /64 hex/);
});

test("the host stores the slot's blob as a download no cache keeps", async () => {
  const r2 = host();
  const answer = await r2.send(put(slot()));
  assert.equal(answer.status, 200);
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.deepEqual(r2.objects.get(BLOB_ID), BODY);
  assert.deepEqual(r2.metadata.get(BLOB_ID), {
    contentType: "application/octet-stream",
    contentDisposition: "attachment",
    cacheControl: "private, no-store",
  });
  const read = await r2.send({ method: "GET", url: `${BASE}/${BLOB_ID}`, headers: {} });
  assert.deepEqual(read.body, BODY);
});

test("the host writes a blob once", async () => {
  const r2 = host();
  const s = slot();
  assert.equal((await r2.send(put(s))).status, 200);
  const again = await r2.send(put(s));
  assert.equal(again.status, 412);
  assert.equal(again.code, "exists");
});

test("the host refuses other bytes than the slot's and stores nothing", async () => {
  const r2 = host();
  const answer = await r2.send(put(slot(), crypto.randomBytes(BODY.length)));
  assert.equal(answer.status, 400);
  assert.equal(answer.code, "refused");
  assert.equal(r2.objects.size, 0);
});

test("the host refuses a slot moved to another blob, length or hash", async () => {
  const r2 = host();
  const s = slot();
  const moved = { ...s, url: s.url.replace(BLOB_ID, "cd".repeat(32)) };
  const longer = { ...s, headers: { ...s.headers, "content-length": String(BODY.length + 1) } };
  const other = Buffer.from("other bytes");
  const rehashed = { ...s, headers: { ...s.headers, "x-amz-content-sha256": sha256Hex(other) } };
  for (const [request, body] of [
    [moved, BODY],
    [longer, BODY],
    [rehashed, other],
  ] as const) {
    const answer = await r2.send(put(request, body));
    assert.equal(answer.status, 403);
    assert.equal(answer.code, "signature");
  }
  assert.equal(r2.objects.size, 0);
});

test("the host refuses a slot signed with another key, a changed signature and a later expiry", async () => {
  const r2 = host();
  const s = slot();
  const url = new URL(s.url);
  const signature = url.searchParams.get("t") ?? "";
  const flipped = `${signature.slice(0, -1)}${signature.endsWith("0") ? "1" : "0"}`;
  const later = String(Number(url.searchParams.get("e")) + 3600);
  const forged = [
    slot({ key: Buffer.alloc(32, 8) }).url,
    s.url.replace(signature, flipped),
    s.url.replace(`e=${url.searchParams.get("e")}`, `e=${later}`),
  ];
  for (const forgedUrl of forged) {
    const answer = await r2.send(put({ ...s, url: forgedUrl }));
    assert.equal(answer.status, 403);
    assert.equal(answer.code, "signature");
  }
  assert.equal(r2.objects.size, 0);
});

test("the host refuses a slot past its expiry", async () => {
  const r2 = host();
  const answer = await r2.send(put(slot({ now: new Date(Date.now() - 901_000) })));
  assert.equal(answer.status, 403);
  assert.equal(answer.code, "expired");
  assert.equal(r2.objects.size, 0);
});

test("the host refuses a request that is not shaped like a slot", async () => {
  const r2 = host();
  const s = slot();
  const url = new URL(s.url);
  const without = (name: string) => {
    const headers = { ...s.headers };
    delete headers[name];
    return headers;
  };
  const shapes: [FakeRequest, number, string][] = [
    [{ ...put(s), url: `${BASE}/up/${BLOB_ID}` }, 403, "signature"],
    [{ ...put(s), url: `${BASE}/up/${BLOB_ID}?e=soon&t=${url.searchParams.get("t")}` }, 403, "signature"],
    [{ ...put(s), url: `${BASE}/up/${BLOB_ID}?e=${url.searchParams.get("e")}&t=zz` }, 403, "signature"],
    [{ ...put(s), headers: without("content-length") }, 400, "headers"],
    [{ ...put(s), headers: without("x-amz-content-sha256") }, 400, "headers"],
    [{ ...put(s), headers: { ...s.headers, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" } }, 400, "headers"],
    [{ ...put(s), url: `${BASE}/up/short${url.search}` }, 404, "not found"],
    [{ ...put(s), url: `${BASE}/up/${BLOB_ID}/more${url.search}` }, 404, "not found"],
    [{ ...put(s), url: `${BASE}/up/${"AB".repeat(32)}${url.search}` }, 404, "not found"],
  ];
  for (const [request, status, code] of shapes) {
    const answer = await r2.send(request);
    assert.equal(answer.status, status, request.url);
    assert.equal(answer.code, code, request.url);
  }
  assert.equal(r2.objects.size, 0);
});

test("the host takes nothing but a PUT", async () => {
  const r2 = host();
  const s = slot();
  for (const method of ["GET", "POST", "DELETE", "HEAD"]) {
    const answer = await r2.send({ method, url: s.url, headers: {} });
    assert.equal(answer.status, 405, method);
    assert.equal(answer.headers.allow, "PUT");
  }
});

test("the host says a bucket failure without saying why", async () => {
  const r2 = host();
  r2.failWrites = true;
  const answer = await r2.send(put(slot()));
  assert.equal(answer.status, 400);
  assert.equal(answer.code, "refused");
  assert.equal(answer.body.toString("utf8"), "refused");
});
