// AWS Signature Version 4, as R2's S3 API checks it: the published AWS
// examples, then the upload URL the media route hands out.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { authorizationHeaders, presignUrl, uploadRequest } from "../../src/server/r2";
import { FakeR2 } from "../helpers/fake-r2";

const AWS_EXAMPLE = {
  host: "examplebucket.s3.amazonaws.com",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  now: new Date(Date.UTC(2013, 4, 24, 0, 0, 0)),
};
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// "Authenticating Requests: Using Query Parameters", the presigned GET example.
test("a presigned URL matches the AWS example", () => {
  const url = new URL(
    presignUrl({
      ...AWS_EXAMPLE,
      method: "GET",
      path: "/test.txt",
      headers: {},
      expiresSeconds: 86400,
    }),
  );
  assert.equal(url.host, "examplebucket.s3.amazonaws.com");
  assert.equal(url.pathname, "/test.txt");
  assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.equal(url.searchParams.get("X-Amz-Credential"), "AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request");
  assert.equal(
    url.searchParams.get("X-Amz-Signature"),
    "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
  );
});

// "Authenticating Requests: Using the Authorization Header", the GET Object example.
test("an Authorization header matches the AWS example", () => {
  const h = authorizationHeaders({
    ...AWS_EXAMPLE,
    method: "GET",
    path: "/test.txt",
    headers: { range: "bytes=0-9" },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(h["x-amz-date"], "20130524T000000Z");
  assert.equal(h["x-amz-content-sha256"], EMPTY_SHA256);
  assert.equal(
    h.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date," +
      "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});

const R2 = {
  endpoint: "https://acct.r2.cloudflarestorage.com",
  bucket: "hqchat-media",
  accessKeyId: "key",
  secretAccessKey: "secret",
};

test("an upload URL fixes the length, the hash, create-only and safe metadata", () => {
  const sha256 = "ab".repeat(32);
  const up = uploadRequest(R2, { key: "cd".repeat(32), size: 4242, sha256, expiresSeconds: 900, now: new Date(0) });
  const url = new URL(up.url);
  assert.equal(url.origin, "https://acct.r2.cloudflarestorage.com");
  assert.equal(url.pathname, `/hqchat-media/${"cd".repeat(32)}`);
  assert.equal(url.searchParams.get("X-Amz-Expires"), "900");
  assert.equal(url.searchParams.get("X-Amz-Credential"), "key/19700101/auto/s3/aws4_request");
  assert.deepEqual(up.headers, {
    "cache-control": "private, no-store",
    "content-disposition": "attachment",
    "content-length": "4242",
    "content-type": "application/octet-stream",
    "if-none-match": "*",
    "x-amz-content-sha256": sha256,
  });
  // Every header the client must send is signed, host included.
  assert.equal(
    url.searchParams.get("X-Amz-SignedHeaders"),
    "cache-control;content-disposition;content-length;content-type;host;if-none-match;x-amz-content-sha256",
  );
  assert.equal(up.method, "PUT");
});

test("a different length, hash or key gives a different signature", () => {
  const base = { key: "cd".repeat(32), size: 4242, sha256: "ab".repeat(32), expiresSeconds: 900, now: new Date(0) };
  const sig = (o: typeof base) => new URL(uploadRequest(R2, o).url).searchParams.get("X-Amz-Signature");
  const s = sig(base);
  assert.notEqual(sig({ ...base, size: 4243 }), s);
  assert.notEqual(sig({ ...base, sha256: "ac".repeat(32) }), s);
  assert.notEqual(sig({ ...base, key: "ce".repeat(32) }), s);
});

// What the production bucket answered on 2026-12-22, kept as a fake R2: an
// upload URL that signs the body's hash as its payload line was refused there
// (403 SignatureDoesNotMatch), and no file could be sent.
const BODY = crypto.randomBytes(4096);
const slotFor = (body: Buffer, key = crypto.randomBytes(32).toString("hex")) =>
  uploadRequest(R2, {
    key,
    size: body.length,
    sha256: crypto.createHash("sha256").update(body).digest("hex"),
    expiresSeconds: 900,
    now: new Date(),
  });

test("R2 takes the upload URL with the slot's headers and its blob", async () => {
  const r2 = new FakeR2(R2.secretAccessKey, "https://media.example");
  const up = slotFor(BODY);
  const put = await r2.send({ method: "PUT", url: up.url, headers: up.headers, body: BODY });
  assert.equal(put.status, 200, put.code);
  assert.equal(r2.objects.size, 1);
});

test("R2 refuses other bytes, another length, a missing header and a second write", async () => {
  const r2 = new FakeR2(R2.secretAccessKey, "https://media.example");
  const up = slotFor(BODY);
  const send = (headers: Record<string, string>, body: Buffer) =>
    r2.send({ method: "PUT", url: up.url, headers, body });

  assert.equal((await send(up.headers, crypto.randomBytes(BODY.length))).code, "XAmzContentSHA256Mismatch");
  const longer = crypto.randomBytes(BODY.length + 1);
  assert.equal(
    (await send({ ...up.headers, "content-length": String(longer.length) }, longer)).code,
    "SignatureDoesNotMatch",
  );
  const { "if-none-match": _, ...unconditional } = up.headers;
  assert.equal((await send(unconditional, BODY)).code, "SignatureDoesNotMatch");
  assert.equal(r2.objects.size, 0);

  assert.equal((await send(up.headers, BODY)).status, 200);
  assert.equal((await send(up.headers, BODY)).code, "PreconditionFailed");
});
