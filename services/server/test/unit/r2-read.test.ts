// The server's read of one blob from the bucket: exactly the bytes it asked
// for, or an answer that says there are none.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { getObject, type R2Config } from "../../src/server/r2";

const CONFIG: R2Config = {
  endpoint: "https://account.r2.example",
  bucket: "media-test",
  accessKeyId: "key",
  secretAccessKey: "secret",
};
const KEY = "ab".repeat(32);
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers the next request with `status` and a body sent in `chunks`. */
function answer(status: number, chunks: Uint8Array[] = []): { seen: Array<{ url: string; init: RequestInit }> } {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });
    return new Response(status === 200 ? body : null, { status });
  }) as typeof fetch;
  return { seen };
}

test("a blob is read whole, signed, from its key in the bucket", async () => {
  const { seen } = answer(200, [Uint8Array.of(1, 2, 3), Uint8Array.of(4), Uint8Array.of(5, 6)]);
  const got = await getObject(CONFIG, KEY, 6);
  assert.deepEqual(got, Buffer.from([1, 2, 3, 4, 5, 6]));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, `https://account.r2.example/media-test/${KEY}`);
  const headers = seen[0]!.init.headers as Record<string, string>;
  assert.match(headers.authorization!, /^AWS4-HMAC-SHA256 Credential=key\//);
  assert.equal(seen[0]!.init.method, undefined, "a GET");
});

test("a blob that is longer or shorter than it was said to be is not one", async () => {
  answer(200, [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5)]);
  assert.equal(await getObject(CONFIG, KEY, 4), null, "longer: the read stops");
  answer(200, [Uint8Array.of(1, 2, 3)]);
  assert.equal(await getObject(CONFIG, KEY, 4), null, "shorter");
});

test("a key the bucket does not hold is missing; any other answer is no answer", async () => {
  answer(404);
  assert.equal(await getObject(CONFIG, KEY, 4), "missing");
  answer(500);
  assert.equal(await getObject(CONFIG, KEY, 4), null);
  answer(204);
  assert.equal(await getObject(CONFIG, KEY, 4), null);
  globalThis.fetch = (async () => {
    throw new Error("unreachable");
  }) as typeof fetch;
  assert.equal(await getObject(CONFIG, KEY, 4), null);
});

test("only a blob id is read", async () => {
  const { seen } = answer(200, []);
  await assert.rejects(getObject(CONFIG, "../other", 4), /64 hex/);
  assert.equal(seen.length, 0);
});
