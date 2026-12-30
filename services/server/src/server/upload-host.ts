// Upload slots for the media domain. A blob is uploaded to the same host it
// is read from: a Worker on `/up/*` of the media domain
// (infra/workers/media-upload.mjs) checks the signature made here and writes
// the bucket. The server and the Worker share one key; nothing else lets a
// client write.
//
// The signature covers the blob id, the length, the body's SHA-256 and the
// expiry, so a slot fits one blob and nothing else. It travels in the URL: an
// app accepts a slot only with the headers listed below
// (core/hqchat-engine/src/media.rs), so it cannot be a header.

import * as crypto from "node:crypto";

export interface UploadHost {
  /** The media domain, `https://media.example`. */
  base: string;
  /** The 32 bytes the Worker holds too. */
  key: Buffer;
}

/** What a client sends to upload one blob. */
export interface UploadRequest {
  method: "PUT";
  url: string;
  /** Every one must be sent, with exactly this value. */
  headers: Record<string, string>;
}

/** The one blob a slot is for, and how long the slot lasts. */
export interface UploadOf {
  blobId: string;
  size: number;
  /** Hex SHA-256 of the blob. */
  sha256: string;
  expiresSeconds: number;
  now: Date;
}

/** The first line of what is signed: another version is another signature. */
const SIGNED_AS = "hqchat-upload-v1";
const BLOB_ID = /^[0-9a-f]{64}$/;

/**
 * A signed PUT for one blob. The Worker holds the length and the hash it
 * receives against the signature, the bucket holds the bytes against the hash,
 * and the write is create-only, so the URL cannot overwrite the blob once
 * written. The Worker stores every blob as a download kept in no cache,
 * whatever is sent; the headers say the same, and an app refuses a slot
 * without the length and the hash among them.
 */
export function uploadRequest(host: UploadHost, o: UploadOf): UploadRequest {
  if (!BLOB_ID.test(o.blobId)) throw new Error("a media key is 64 hex characters");
  const expires = Math.floor(o.now.getTime() / 1000) + o.expiresSeconds;
  const signature = crypto
    .createHmac("sha256", host.key)
    .update([SIGNED_AS, o.blobId, String(o.size), o.sha256, String(expires)].join("\n"))
    .digest("hex");
  return {
    method: "PUT",
    url: `${host.base}/up/${o.blobId}?e=${expires}&t=${signature}`,
    headers: {
      "cache-control": "private, no-store",
      "content-disposition": "attachment",
      "content-length": String(o.size),
      "content-type": "application/octet-stream",
      "if-none-match": "*",
      "x-amz-content-sha256": o.sha256,
    },
  };
}
