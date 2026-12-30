// The media domain as an upload slot and a download meet it: the upload
// Worker on `/up/*` (the deployed file, infra/workers/media-upload.mjs) in
// front of a bucket, and the bucket's public read on every other path. The
// bucket is a stand-in for R2's Workers binding as its reference describes
// `put`: `null` when the `onlyIf` condition fails, an error when the bytes do
// not match the stated SHA-256.

import * as crypto from "node:crypto";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export interface FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Buffer;
}

export interface FakeAnswer {
  status: number;
  /** Why the host refused, when it says. */
  code?: string;
  headers: Record<string, string>;
  body: Buffer;
}

interface PutOptions {
  onlyIf: Headers;
  sha256: string;
  httpMetadata: Record<string, string>;
}

interface Worker {
  default: { fetch(request: Request, env: { BUCKET: unknown; UPLOAD_KEY: string }): Promise<Response> };
}

const WORKER = pathToFileURL(path.resolve(__dirname, "../../../../infra/workers/media-upload.mjs")).href;
const sha256Hex = (data: crypto.BinaryLike) => crypto.createHash("sha256").update(data).digest("hex");

/** One bucket behind the media domain. */
export class FakeR2 {
  readonly objects = new Map<string, Buffer>();
  readonly metadata = new Map<string, Record<string, string>>();
  /** The bucket refuses every write, as on an R2 outage. */
  failWrites = false;

  constructor(
    private readonly uploadKey: Buffer,
    private readonly publicBase: string,
  ) {}

  private readonly bucket = {
    put: async (key: string, value: ReadableStream | null, options: PutOptions): Promise<{ key: string } | null> => {
      if (this.failWrites) throw new Error("put: we encountered an internal error (10001)");
      const body = Buffer.from(await new Response(value).arrayBuffer());
      if (options.sha256 !== sha256Hex(body)) throw new Error("put: the SHA-256 checksum did not match");
      if (options.onlyIf.get("if-none-match") === "*" && this.objects.has(key)) return null;
      this.objects.set(key, body);
      this.metadata.set(key, options.httpMetadata);
      return { key };
    },
  };

  /** Answers a request as the media domain would. */
  send = async (req: FakeRequest): Promise<FakeAnswer> => {
    const url = new URL(req.url);
    if (url.origin !== this.publicBase) throw new Error(`no such host: ${url.host}`);
    if (!url.pathname.startsWith("/up/")) return this.read(req, url.pathname.slice(1));
    const worker = (await import(WORKER)) as Worker;
    const request = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.body && req.method === "PUT" ? { body: new Uint8Array(req.body) } : {}),
    });
    const res = await worker.default.fetch(request, {
      BUCKET: this.bucket,
      UPLOAD_KEY: this.uploadKey.toString("hex"),
    });
    const body = Buffer.from(await res.arrayBuffer());
    const headers = Object.fromEntries(res.headers.entries());
    const code = res.status >= 400 && body.length > 0 ? body.toString("utf8") : undefined;
    return code ? { status: res.status, code, headers, body } : { status: res.status, headers, body };
  };

  /** Deletes as the S3 API does: gone whether or not it was there. */
  remove = async (key: string): Promise<boolean> => {
    this.objects.delete(key);
    this.metadata.delete(key);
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
