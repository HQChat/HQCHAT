// Media: the server hands out upload slots and deletes blobs on the
// receiver's word. It never sees a file: blobs are sealed by the sender under
// a secret that travels only inside a ratchet message, uploaded to the media
// domain with a signed URL (upload-host.ts), and read from that domain by id.
//
//   POST /media/upload   (session)  { size, sha256 } → { blobId, deleteToken, upload, download }
//   POST /media/delete   (no session) { blobId, deleteToken } → { ok }
//
// A delete needs no session on purpose: the token is the capability, and an
// account on the delete would tell this server who received what.

import * as crypto from "node:crypto";
import type * as http from "node:http";
import { DB } from "./db/api";
import { HttpError, readJson, requireHex, send } from "./http";
import { positive } from "./limits";
import { deleteObject, getObject, type R2Config } from "./r2";
import { uploadRequest } from "./upload-host";

export interface MediaConfig {
  /** The bucket's S3 endpoint: the server's own deletes, and nothing a client is sent to. */
  r2: R2Config;
  /** Where blobs are written and read, `https://media.example`: a host that serves nothing but blobs. */
  publicBase: string;
  /** The key upload slots are signed with; the Worker on the media domain holds it too. */
  uploadKey: Buffer;
  maxBytes: number;
  uploadsPerDay: number;
  bytesPerDay: number;
  uploadUrlSeconds: number;
  /** Wrong tokens tolerated per blob per hour. */
  deleteAttemptsPerHour: number;
}

/** The smallest blob a client seals: header, length prefix, one tag. */
const MIN_BLOB_BYTES = 45 + 8 + 16;
const HOUR_SECONDS = 60 * 60;

const SETTINGS = [
  "MEDIA_R2_ENDPOINT",
  "MEDIA_R2_BUCKET",
  "MEDIA_R2_ACCESS_KEY_ID",
  "MEDIA_R2_SECRET_ACCESS_KEY",
  "MEDIA_PUBLIC_BASE",
  "MEDIA_UPLOAD_KEY",
] as const;

function httpsBase(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`${name} must be an https origin with no path`);
  }
  return url.origin;
}

/**
 * Media settings from the environment: none set is media off; some set is a
 * boot error, never a half-working feature. The secrets come from
 * `MEDIA_R2_SECRET_ACCESS_KEY_FILE` and `MEDIA_UPLOAD_KEY_FILE` (the `*_FILE`
 * convention).
 */
export function parseMediaConfig(env: Record<string, string | undefined>): MediaConfig | null {
  const present = SETTINGS.filter((k) => env[k]?.trim());
  if (present.length === 0) return null;
  if (present.length !== SETTINGS.length) {
    const missing = SETTINGS.filter((k) => !present.includes(k));
    throw new Error(`media is half configured: ${missing.join(", ")} missing`);
  }
  const bucket = env.MEDIA_R2_BUCKET!.trim();
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("MEDIA_R2_BUCKET is not a bucket name");
  const uploadKey = env.MEDIA_UPLOAD_KEY!.trim();
  if (!/^[0-9a-f]{64}$/.test(uploadKey)) throw new Error("MEDIA_UPLOAD_KEY must be 64 hex characters");
  return {
    r2: {
      endpoint: httpsBase("MEDIA_R2_ENDPOINT", env.MEDIA_R2_ENDPOINT!.trim()),
      bucket,
      accessKeyId: env.MEDIA_R2_ACCESS_KEY_ID!.trim(),
      secretAccessKey: env.MEDIA_R2_SECRET_ACCESS_KEY!.trim(),
    },
    publicBase: httpsBase("MEDIA_PUBLIC_BASE", env.MEDIA_PUBLIC_BASE!.trim()),
    uploadKey: Buffer.from(uploadKey, "hex"),
    // One request per blob, and the media domain takes a body of 100 MB at most: the default keeps
    // to images and short clips.
    maxBytes: positive(env, "MEDIA_MAX_BYTES", 64 * 1024 * 1024),
    uploadsPerDay: positive(env, "MEDIA_UPLOADS_PER_DAY", 300),
    bytesPerDay: positive(env, "MEDIA_BYTES_PER_DAY", 2 * 1024 * 1024 * 1024),
    uploadUrlSeconds: positive(env, "MEDIA_UPLOAD_URL_SECONDS", 15 * 60),
    deleteAttemptsPerHour: positive(env, "MEDIA_DELETE_ATTEMPTS_PER_HOUR", 20),
  };
}

/** The live settings and the calls that leave for R2; tests replace them. */
export const MEDIA: {
  config: MediaConfig | null;
  deleteObject: (config: R2Config, key: string) => Promise<boolean>;
  getObject: (config: R2Config, key: string, bytes: number) => Promise<Buffer | "missing" | null>;
} = {
  config: parseMediaConfig(process.env),
  deleteObject: (config, key) => deleteObject(config, key),
  getObject: (config, key, bytes) => getObject(config, key, bytes),
};

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest();

function enabled(res: http.ServerResponse): MediaConfig | null {
  if (!MEDIA.config) send(res, 503, { error: "MEDIA_DISABLED" });
  return MEDIA.config;
}

/** POST /media/upload: a slot for one blob of a stated size and hash. */
export async function mediaUpload(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const config = enabled(res);
  if (!config) return;
  const body = await readJson(req);
  const size = body.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < MIN_BLOB_BYTES || size > config.maxBytes) {
    throw new HttpError(400, "INVALID_FIELD", `size must be an integer in ${MIN_BLOB_BYTES}..${config.maxBytes}`);
  }
  const hash = requireHex(body, "sha256", 32).toLowerCase();
  const blobId = crypto.randomBytes(32).toString("hex");
  const deleteToken = crypto.randomBytes(32);
  const claimed = await DB.claimMediaUpload(
    { blobId, uploaderId: id, sha256: hash, size, deleteHash: sha256(deleteToken) },
    config,
  );
  if (!claimed) {
    return send(res, 429, { error: "RATE_LIMITED", limit: config.uploadsPerDay, bytes: config.bytesPerDay });
  }
  const now = new Date();
  send(res, 200, {
    blobId,
    deleteToken: deleteToken.toString("hex"),
    upload: uploadRequest(
      { base: config.publicBase, key: config.uploadKey },
      { blobId, size, sha256: hash, expiresSeconds: config.uploadUrlSeconds, now },
    ),
    download: `${config.publicBase}/${blobId}`,
    expiresAt: new Date(now.getTime() + config.uploadUrlSeconds * 1000).toISOString(),
  });
}

/** POST /media/delete: removes a blob for whoever holds its delete token. */
export async function mediaDelete(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const config = enabled(res);
  if (!config) return;
  const body = await readJson(req);
  const blobId = requireHex(body, "blobId", 32).toLowerCase();
  const token = Buffer.from(requireHex(body, "deleteToken", 32), "hex");
  // An unknown blob and a wrong token answer alike.
  const notFound = () => send(res, 404, { error: "NOT_FOUND" });
  const row = await DB.mediaUpload(blobId);
  if (!row) return notFound();
  // Counted only for blobs that exist, so random ids cannot fill the counters.
  if ((await DB.bumpCounter(`media:delete:${blobId}`, HOUR_SECONDS)) > config.deleteAttemptsPerHour) {
    return send(res, 429, { error: "RATE_LIMITED", limit: config.deleteAttemptsPerHour });
  }
  if (!crypto.timingSafeEqual(sha256(token), row.deleteHash)) return notFound();
  // Asked of the storage every time, also for a blob already marked deleted:
  // while its upload URL is good the same bytes can be stored under the id
  // again. The cap on attempts above bounds the calls.
  if (!(await MEDIA.deleteObject(config.r2, blobId))) return send(res, 502, { error: "STORAGE_UNAVAILABLE" });
  await DB.markMediaDeleted(blobId);
  send(res, 200, { ok: true });
}
