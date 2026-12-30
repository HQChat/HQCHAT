// Whether a file can reach the media bucket and come back, asked of the media
// domain itself.
//
//   hqcat-ops check-media        (on the app host)
//
// The unit tests run the upload Worker against a stand-in bucket; only the
// deployed Worker, its route and R2 say what they accept today. This uploads
// one small blob of random bytes exactly as an app does (a slot from
// `uploadRequest`, a PUT with the slot's headers), reads it back through the
// same domain, checks that the slot takes no second write and no other bytes,
// then deletes what it wrote.
// Run it after a deployment that touches media, and when sends fail.

import "../src/common/config";
import * as crypto from "node:crypto";
import * as https from "node:https";
import { disconnect } from "../src/server/db/pg";
import { MEDIA, type MediaConfig } from "../src/server/media";
import { deleteObject } from "../src/server/r2";
import { uploadRequest } from "../src/server/upload-host";

export interface Request {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Buffer;
}

export interface Answer {
  status: number;
  /** Why it was refused: the upload host's word, or R2's error code. */
  code?: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface Io {
  send: (req: Request) => Promise<Answer>;
  remove: (key: string) => Promise<boolean>;
  say: (line: string) => void;
}

const BLOB_BYTES = 64 * 1024;
const sha256Hex = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const told = (a: Answer) => `${a.status}${a.code ? ` ${a.code}` : ""}`;

/** Runs the check; true when every step went as an app needs it to. */
export async function check(config: MediaConfig, io: Io): Promise<boolean> {
  let ok = true;
  const step = (passed: boolean, line: string) => {
    io.say(`${passed ? "ok  " : "FAIL"}  ${line}`);
    ok &&= passed;
  };
  const slot = (blobId: string, body: Buffer) =>
    uploadRequest(
      { base: config.publicBase, key: config.uploadKey },
      { blobId, size: body.length, sha256: sha256Hex(body), expiresSeconds: 300, now: new Date() },
    );
  const key = crypto.randomBytes(32).toString("hex");
  const other = crypto.randomBytes(32).toString("hex");
  const body = crypto.randomBytes(BLOB_BYTES);
  const download = `${config.publicBase}/${key}`;
  try {
    const up = slot(key, body);
    const put = await io.send({ method: "PUT", url: up.url, headers: up.headers, body });
    step(put.status >= 200 && put.status < 300, `upload with a slot's URL and headers: ${told(put)}`);
    if (put.status >= 200 && put.status < 300) {
      const got = await io.send({ method: "GET", url: download, headers: { "accept-encoding": "identity" } });
      step(got.status === 200 && got.body.equals(body), `read back from ${config.publicBase}: ${told(got)}`);
      const part = await io.send({
        method: "GET",
        url: download,
        headers: { "accept-encoding": "identity", range: "bytes=100-199" },
      });
      const exact =
        part.status === 206 &&
        (part.headers["content-range"] ?? "").startsWith("bytes 100-199/") &&
        part.body.equals(body.subarray(100, 200));
      step(exact, `a range of it (videos stream by ranges): ${told(part)}`);
      const again = await io.send({ method: "PUT", url: up.url, headers: up.headers, body });
      step(again.status === 412, `a second write to the slot is refused: ${told(again)}`);
    }
    const forged = slot(other, body);
    const wrong = await io.send({
      method: "PUT",
      url: forged.url,
      headers: forged.headers,
      body: crypto.randomBytes(BLOB_BYTES),
    });
    step(wrong.status >= 400 && wrong.status < 500, `other bytes than the slot's are refused: ${told(wrong)}`);
  } finally {
    const gone = (await io.remove(key)) && (await io.remove(other));
    step(gone, "the test blobs are deleted");
  }
  const after = await io.send({ method: "GET", url: download, headers: {} });
  step(after.status === 404, `nothing is left to read: ${told(after)}`);
  return ok;
}

/** What a refusal says of itself: the upload host answers one plain word, R2 an XML error. */
export function reason(contentType: string | undefined, body: Buffer): string | undefined {
  const text = body.subarray(0, 512).toString("utf8");
  if (contentType?.startsWith("text/plain")) return /^[a-z ]{1,32}$/.test(text) ? text : undefined;
  return /<Code>([^<]*)</.exec(text)?.[1];
}

/**
 * One HTTPS request with exactly these headers (the slot's signature covers
 * the length and the hash). `request` is `https.request` everywhere but in a
 * test, which has no certificate to serve.
 */
export function send(req: Request, request: typeof https.request = https.request): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const out = request(req.url, { method: req.method, headers: req.headers, timeout: 30_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) if (typeof value === "string") headers[name] = value;
        const status = res.statusCode ?? 0;
        const code = status >= 400 ? reason(headers["content-type"], body) : undefined;
        resolve(code ? { status, code, headers, body } : { status, headers, body });
      });
      res.on("error", reject);
    });
    out.on("timeout", () => out.destroy(new Error(`no answer from ${new URL(req.url).host}`)));
    out.on("error", reject);
    out.end(req.body);
  });
}

export async function main(): Promise<void> {
  const config = MEDIA.config;
  if (!config) {
    console.log("Media is off on this deployment: no MEDIA_* settings.");
    process.exitCode = 1;
    return;
  }
  console.log(`Media bucket ${config.r2.bucket}, read at ${config.publicBase}`);
  const ok = await check(config, {
    send,
    remove: (key) => deleteObject(config.r2, key),
    say: (line) => console.log(line),
  });
  console.log(ok ? "Media storage works." : "Media storage does NOT work: files cannot be sent.");
  if (!ok) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((e: unknown) => {
      console.error(`check-media: ${(e as Error).message}`);
      process.exitCode = 1;
    })
    .finally(() => disconnect());
}
