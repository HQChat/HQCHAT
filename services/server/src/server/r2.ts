// AWS Signature Version 4 for R2's S3 API: presigned upload URLs and the
// server's own deletes. A few dozen lines over node:crypto rather than an SDK,
// so what the server can ask of the bucket is all here to read.

import * as crypto from "node:crypto";

/** Where the media bucket is and the token that may write to it, and nothing else. */
export interface R2Config {
  /** The account's S3 endpoint, `https://<account>.r2.cloudflarestorage.com`. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

interface Signing {
  method: string;
  host: string;
  /** The absolute path, already made of URI-safe segments. */
  path: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Lowercase names; `host` is added. */
  headers: Record<string, string>;
  /** Hex SHA-256 of the body. */
  payloadHash: string;
  now: Date;
}

const SERVICE = "s3";
/** R2 has one region. */
const R2_REGION = "auto";
/** What a presigned URL's signature holds where the body's hash would be. */
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

const hmac = (key: crypto.BinaryLike, data: string) => crypto.createHmac("sha256", key).update(data).digest();
const sha256Hex = (data: string) => crypto.createHash("sha256").update(data).digest("hex");

/** RFC 3986 unreserved characters stay; everything else is %XX, as SigV4 wants. */
function encode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function stamps(now: Date): { amzDate: string; day: string } {
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  return { amzDate, day: amzDate.slice(0, 8) };
}

function signingKey(secret: string, day: string, region: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), SERVICE), "aws4_request");
}

/** The signature over a canonical request, and the header list it covers. */
function sign(s: Signing, query: Record<string, string>, amzDate: string, day: string) {
  const headers: Record<string, string> = { ...s.headers, host: s.host };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]!.trim()}\n`).join("");
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${encode(k)}=${encode(query[k]!)}`)
    .join("&");
  const canonicalRequest = [s.method, s.path, canonicalQuery, canonicalHeaders, signedHeaders, s.payloadHash].join(
    "\n",
  );
  const scope = `${day}/${s.region}/${SERVICE}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = hmac(signingKey(s.secretAccessKey, day, s.region), toSign).toString("hex");
  return { signature, signedHeaders, canonicalQuery, scope };
}

/**
 * A URL that authorizes one request, with exactly these headers, until it
 * expires. Its signature never covers the body. R2 takes the payload line of
 * a presigned request from the query, or else the literal `UNSIGNED-PAYLOAD`,
 * and never from a header: a body hash signed in its place is refused with
 * 403 SignatureDoesNotMatch (seen against the production bucket, 2026-12-22;
 * `hqcat-ops check-media` asks R2 again). A body is bound by signing an
 * `x-amz-content-sha256` header instead, as `uploadRequest` does.
 */
export function presignUrl(s: Omit<Signing, "payloadHash"> & { expiresSeconds: number }): string {
  const { amzDate, day } = stamps(s.now);
  const names = Object.keys({ ...s.headers, host: s.host }).sort();
  const query: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${s.accessKeyId}/${day}/${s.region}/${SERVICE}/aws4_request`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(s.expiresSeconds),
    "X-Amz-SignedHeaders": names.join(";"),
  };
  const { signature, canonicalQuery } = sign({ ...s, payloadHash: UNSIGNED_PAYLOAD }, query, amzDate, day);
  return `https://${s.host}${s.path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** The headers that authorize a request the server sends itself. */
export function authorizationHeaders(s: Signing): Record<string, string> {
  const { amzDate, day } = stamps(s.now);
  const signed: Signing = {
    ...s,
    headers: { ...s.headers, "x-amz-content-sha256": s.payloadHash, "x-amz-date": amzDate },
  };
  const { signature, signedHeaders, scope } = sign(signed, {}, amzDate, day);
  return {
    ...signed.headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${s.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`,
  };
}

function target(config: R2Config, key: string): { host: string; path: string } {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("a media key is 64 hex characters");
  return { host: new URL(config.endpoint).host, path: `/${encode(config.bucket)}/${key}` };
}

/** What a client sends to upload one blob. */
export interface UploadRequest {
  method: "PUT";
  url: string;
  /** Every one must be sent, with exactly this value: each is signed. */
  headers: Record<string, string>;
}

/**
 * A presigned PUT for one blob. The length and the body's SHA-256 are signed
 * headers: R2 checks the bytes it receives against `x-amz-content-sha256`
 * (400 XAmzContentSHA256Mismatch), so it refuses any other bytes, and another
 * length no longer matches the signature. `If-None-Match: *` makes it
 * create-only, so the URL cannot overwrite the blob once written. The
 * metadata is what the public media domain serves back: never sniffed as a
 * page, always a download, and kept in no cache: the blob is deleted once
 * received, and an edge copy would outlive it.
 */
export function uploadRequest(
  config: R2Config,
  o: { key: string; size: number; sha256: string; expiresSeconds: number; now: Date },
): UploadRequest {
  const headers = {
    "cache-control": "private, no-store",
    "content-disposition": "attachment",
    "content-length": String(o.size),
    "content-type": "application/octet-stream",
    "if-none-match": "*",
    "x-amz-content-sha256": o.sha256,
  };
  const url = presignUrl({
    method: "PUT",
    ...target(config, o.key),
    region: R2_REGION,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    headers,
    expiresSeconds: o.expiresSeconds,
    now: o.now,
  });
  return { method: "PUT", url, headers };
}

/** Deletes one blob; true once it is gone (R2 answers 204 whether or not it existed). */
export async function deleteObject(config: R2Config, key: string, now = new Date()): Promise<boolean> {
  const { host, path } = target(config, key);
  const headers = authorizationHeaders({
    method: "DELETE",
    host,
    path,
    region: R2_REGION,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    headers: {},
    payloadHash: sha256Hex(""),
    now,
  });
  const res = await fetch(`https://${host}${path}`, {
    method: "DELETE",
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  return res.status === 204 || res.status === 404;
}
