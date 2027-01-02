// AWS Signature Version 4 for R2's S3 API: the server's own deletes, and its
// read of a file a report hands in. A few
// dozen lines over node:crypto rather than an SDK, so what the server can ask
// of the bucket is all here to read. Clients never meet this endpoint: they
// upload to the media domain (upload-host.ts).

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

/** The signature over a canonical request with no query, and the header list it covers. */
function sign(s: Signing, amzDate: string, day: string) {
  const headers: Record<string, string> = { ...s.headers, host: s.host };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]!.trim()}\n`).join("");
  const canonicalRequest = [s.method, s.path, "", canonicalHeaders, signedHeaders, s.payloadHash].join("\n");
  const scope = `${day}/${s.region}/${SERVICE}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = hmac(signingKey(s.secretAccessKey, day, s.region), toSign).toString("hex");
  return { signature, signedHeaders, scope };
}

/** The headers that authorize a request the server sends itself. */
export function authorizationHeaders(s: Signing): Record<string, string> {
  const { amzDate, day } = stamps(s.now);
  const signed: Signing = {
    ...s,
    headers: { ...s.headers, "x-amz-content-sha256": s.payloadHash, "x-amz-date": amzDate },
  };
  const { signature, signedHeaders, scope } = sign(signed, amzDate, day);
  return {
    ...signed.headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${s.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`,
  };
}

function target(config: R2Config, key: string): { host: string; path: string } {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("a media key is 64 hex characters");
  return { host: new URL(config.endpoint).host, path: `/${encode(config.bucket)}/${key}` };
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

/**
 * Reads one blob that is `bytes` long: its bytes, "missing" when the bucket
 * has none under the key, `null` when the storage did not answer or what it
 * sent is not that long. The buffer is allotted once, at `bytes`.
 */
export async function getObject(
  config: R2Config,
  key: string,
  bytes: number,
  now = new Date(),
): Promise<Buffer | "missing" | null> {
  const { host, path } = target(config, key);
  const headers = authorizationHeaders({
    method: "GET",
    host,
    path,
    region: R2_REGION,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    headers: {},
    payloadHash: sha256Hex(""),
    now,
  });
  try {
    const res = await fetch(`https://${host}${path}`, { headers, signal: AbortSignal.timeout(60_000) });
    if (res.status === 404) return "missing";
    if (res.status !== 200 || !res.body) return null;
    const out = Buffer.allocUnsafe(bytes);
    let at = 0;
    // Leaving the loop early cancels the rest of the body.
    for await (const chunk of res.body) {
      if (at + chunk.length > bytes) return null;
      out.set(chunk, at);
      at += chunk.length;
    }
    return at === bytes ? out : null;
  } catch {
    return null;
  }
}
