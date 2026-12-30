// The upload side of the media domain: a Worker on `/up/*` (media.tf). It
// takes the PUT an upload slot describes, checks the server's signature, and
// writes the blob to the media bucket through its binding. Downloads never
// pass here: every other path of the domain is the bucket's own.
//
//   PUT /up/{blob id}?e={expiry, Unix seconds}&t={signature, hex}
//   content-length, x-amz-content-sha256: the blob's length and hash
//
// The signature is HMAC-SHA256, under the key the server holds too
// (UPLOAD_KEY, 32 bytes as hex), of five lines: `hqchat-upload-v1`, the blob
// id, the length, the hash, the expiry
// (services/server/src/server/upload-host.ts). So a slot fits one blob: the
// bucket refuses bytes that do not match the hash, and the write is
// create-only.
//
// An answer says one word about a refusal and nothing about the blob.

const SIGNED_AS = "hqchat-upload-v1";
const PATH = /^\/up\/([0-9a-f]{64})$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,15}$/;

/** What every blob is served back as: a download, never a page, in no cache. */
const STORED_AS = {
  contentType: "application/octet-stream",
  contentDisposition: "attachment",
  cacheControl: "private, no-store",
};

/** @param {string} hex an even number of hex digits */
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/**
 * @param {number} status
 * @param {string} word
 * @param {Record<string, string>} [headers]
 */
const answer = (status, word, headers = {}) =>
  new Response(word, { status, headers: { "cache-control": "no-store", "content-type": "text/plain", ...headers } });

export default {
  /**
   * @param {Request} request
   * @param {{ BUCKET: { put(key: string, value: ReadableStream | null, options: object): Promise<object | null> }, UPLOAD_KEY: string }} env
   */
  async fetch(request, env) {
    if (request.method !== "PUT") return answer(405, "method", { allow: "PUT" });
    const url = new URL(request.url);
    const blobId = PATH.exec(url.pathname)?.[1];
    if (!blobId) return answer(404, "not found");
    const length = request.headers.get("content-length") ?? "";
    const hash = request.headers.get("x-amz-content-sha256") ?? "";
    if (!DIGITS.test(length) || !HEX_32.test(hash)) return answer(400, "headers");
    const expires = url.searchParams.get("e") ?? "";
    const signature = url.searchParams.get("t") ?? "";
    if (!DIGITS.test(expires) || !HEX_32.test(signature)) return answer(403, "signature");

    const key = await crypto.subtle.importKey("raw", bytes(env.UPLOAD_KEY), { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    const signed = new TextEncoder().encode([SIGNED_AS, blobId, length, hash, expires].join("\n"));
    if (!(await crypto.subtle.verify("HMAC", key, bytes(signature), signed))) return answer(403, "signature");
    if (Number(expires) * 1000 < Date.now()) return answer(403, "expired");

    let stored;
    try {
      stored = await env.BUCKET.put(blobId, request.body, {
        onlyIf: new Headers({ "if-none-match": "*" }),
        sha256: hash,
        httpMetadata: STORED_AS,
      });
    } catch {
      return answer(400, "refused");
    }
    return stored ? answer(200, "") : answer(412, "exists");
  },
};
