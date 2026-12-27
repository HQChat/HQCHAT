import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMediaConfig } from "../../src/server/media";

const FULL = {
  MEDIA_R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  MEDIA_R2_BUCKET: "hqchat-media",
  MEDIA_R2_ACCESS_KEY_ID: "key",
  MEDIA_R2_SECRET_ACCESS_KEY: "secret-value",
  MEDIA_PUBLIC_BASE: "https://media.example",
  MEDIA_UPLOAD_KEY: "5e".repeat(32),
};

test("no media settings is media off", () => {
  assert.equal(parseMediaConfig({}), null);
});

test("full settings parse, with the defaults", () => {
  const c = parseMediaConfig(FULL);
  assert.ok(c);
  assert.equal(c.r2.bucket, "hqchat-media");
  assert.equal(c.publicBase, "https://media.example");
  assert.deepEqual(c.uploadKey, Buffer.alloc(32, 0x5e));
  assert.equal(c.maxBytes, 64 * 1024 * 1024);
  assert.equal(c.uploadUrlSeconds, 900);
});

test("half the settings is a boot error that names what is missing, not the values", () => {
  const { MEDIA_R2_BUCKET: _, ...rest } = FULL;
  assert.throws(
    () => parseMediaConfig(rest),
    (e: Error) => {
      assert.match(e.message, /MEDIA_R2_BUCKET/);
      assert.ok(!e.message.includes("secret-value"));
      return true;
    },
  );
});

test("the upload key is one of the settings, and is 32 bytes of hex", () => {
  const { MEDIA_UPLOAD_KEY: _, ...rest } = FULL;
  assert.throws(() => parseMediaConfig(rest), /MEDIA_UPLOAD_KEY missing/);
  for (const bad of ["5e".repeat(31), "5E".repeat(32), "zz".repeat(32), `${"5e".repeat(32)}00`]) {
    assert.throws(
      () => parseMediaConfig({ ...FULL, MEDIA_UPLOAD_KEY: bad }),
      (e: Error) => {
        assert.match(e.message, /MEDIA_UPLOAD_KEY must be 64 hex characters/);
        assert.ok(!e.message.includes(bad));
        return true;
      },
    );
  }
});

test("an endpoint or public base that is not a bare https origin is refused", () => {
  for (const bad of ["http://media.example", "https://media.example/blobs", "not a url"]) {
    assert.throws(() => parseMediaConfig({ ...FULL, MEDIA_PUBLIC_BASE: bad }), /MEDIA_PUBLIC_BASE/);
    assert.throws(() => parseMediaConfig({ ...FULL, MEDIA_R2_ENDPOINT: bad }), /MEDIA_R2_ENDPOINT/);
  }
});

test("a bad bucket name or limit is refused", () => {
  assert.throws(() => parseMediaConfig({ ...FULL, MEDIA_R2_BUCKET: "Bad_Bucket" }), /MEDIA_R2_BUCKET/);
  assert.throws(() => parseMediaConfig({ ...FULL, MEDIA_MAX_BYTES: "-1" }), /MEDIA_MAX_BYTES/);
  assert.throws(() => parseMediaConfig({ ...FULL, MEDIA_MAX_BYTES: "1e3" }), /MEDIA_MAX_BYTES/);
});
