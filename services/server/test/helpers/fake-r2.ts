// R2's S3 endpoint and public domain, as far as an upload slot meets them:
// what the production bucket was seen to answer on 2026-12-22. A presigned
// request's payload line comes from the query (`X-Amz-Content-Sha256`) or is
// the literal `UNSIGNED-PAYLOAD`, never from a header; a signed
// `x-amz-content-sha256` header is then held against the bytes received.

import * as crypto from "node:crypto";

export interface FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Buffer;
}

export interface FakeAnswer {
  status: number;
  /** R2's error code, when it refuses. */
  code?: string;
  headers: Record<string, string>;
  body: Buffer;
}

const hmac = (key: crypto.BinaryLike, data: string) => crypto.createHmac("sha256", key).update(data).digest();
const sha256Hex = (data: crypto.BinaryLike) => crypto.createHash("sha256").update(data).digest("hex");
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The signature R2 computes for a presigned request, from what it receives. */
export function signatureR2Expects(req: FakeRequest, secretAccessKey: string): string {
  const url = new URL(req.url);
  const sent: Record<string, string> = { host: url.host };
  for (const [name, value] of Object.entries(req.headers)) sent[name.toLowerCase()] = value;
  const names = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
  const query = [...url.searchParams.entries()]
    .filter(([k]) => k !== "X-Amz-Signature")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encode(k)}=${encode(v)}`)
    .join("&");
  const payload = url.searchParams.get("X-Amz-Content-Sha256") ?? "UNSIGNED-PAYLOAD";
  const canonical = [
    req.method,
    url.pathname,
    query,
    names.map((n) => `${n}:${(sent[n] ?? "").trim()}\n`).join(""),
    names.join(";"),
    payload,
  ].join("\n");
  const amzDate = url.searchParams.get("X-Amz-Date") ?? "";
  const scope = (url.searchParams.get("X-Amz-Credential") ?? "").split("/").slice(1);
  const [day = "", region = "", service = ""] = scope;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope.join("/"), sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), "aws4_request");
  return hmac(key, toSign).toString("hex");
}

/** One bucket behind an S3 endpoint and a public domain. */
export class FakeR2 {
  readonly objects = new Map<string, Buffer>();

  constructor(
    private readonly secretAccessKey: string,
    private readonly publicBase: string,
  ) {}

  /** Answers a request as R2 would. */
  send = async (req: FakeRequest): Promise<FakeAnswer> => {
    const url = new URL(req.url);
    const refuse = (status: number, code: string): FakeAnswer => ({ status, code, headers: {}, body: Buffer.alloc(0) });
    if (url.origin === this.publicBase) return this.read(req, url.pathname.slice(1));
    if (url.searchParams.get("X-Amz-Signature") !== signatureR2Expects(req, this.secretAccessKey)) {
      return refuse(403, "SignatureDoesNotMatch");
    }
    const key = url.pathname.split("/").slice(2).join("/");
    if (req.method !== "PUT") return refuse(405, "MethodNotAllowed");
    const body = req.body ?? Buffer.alloc(0);
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const stated = headers["x-amz-content-sha256"];
    if (stated && stated !== "UNSIGNED-PAYLOAD" && stated !== sha256Hex(body)) {
      return refuse(400, "XAmzContentSHA256Mismatch");
    }
    if (headers["if-none-match"] === "*" && this.objects.has(key)) return refuse(412, "PreconditionFailed");
    this.objects.set(key, body);
    return { status: 200, headers: { etag: `"${sha256Hex(body).slice(0, 32)}"` }, body: Buffer.alloc(0) };
  };

  /** Deletes as the S3 API does: gone whether or not it was there. */
  remove = async (key: string): Promise<boolean> => {
    this.objects.delete(key);
    return true;
  };

  private read(req: FakeRequest, key: string): FakeAnswer {
    const whole = this.objects.get(key);
    if (!whole) return { status: 404, headers: {}, body: Buffer.alloc(0) };
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (!range) return { status: 200, headers: {}, body: whole };
    const [start, last] = [Number(range[1]), Number(range[2])];
    return {
      status: 206,
      headers: { "content-range": `bytes ${start}-${last}/${whole.length}` },
      body: whole.subarray(start, last + 1),
    };
  }
}
