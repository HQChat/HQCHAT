import { one, q, tx } from "./pg";

/** A row of the upload log. */
export interface MediaUpload {
  blobId: string;
  uploaderId: string;
  deleteHash: Buffer;
}

/** One upload slot to log. */
export interface NewMediaUpload {
  blobId: string;
  uploaderId: string;
  sha256: string;
  size: number;
  deleteHash: Buffer;
}

const INSERT_UPLOAD = `INSERT INTO media_uploads (blob_id, uploader_id, sha256, size, delete_hash)
                       VALUES ($1, $2, $3, $4, $5)`;
const insertParams = (u: NewMediaUpload) => [u.blobId, u.uploaderId, u.sha256, u.size, u.deleteHash];

/** The media upload log (012_media_uploads.sql). */
export const media = {
  /** Records a signed upload slot, with no cap. */
  async recordMediaUpload(u: NewMediaUpload): Promise<void> {
    await q(INSERT_UPLOAD, insertParams(u));
  },

  /**
   * Records a signed upload slot if the account is still under its daily caps.
   * The check and the insert run in one transaction under a lock on the
   * account, so requests sent together cannot all pass the check before any
   * of them is logged. False, and nothing logged, when a cap is reached.
   */
  async claimMediaUpload(u: NewMediaUpload, caps: { uploadsPerDay: number; bytesPerDay: number }): Promise<boolean> {
    return tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`media_upload:${u.uploaderId}`]);
      const used = await c.query<{ count: string; bytes: string }>(
        `SELECT count(*)::text AS count, coalesce(sum(size), 0)::text AS bytes
           FROM media_uploads
          WHERE uploader_id = $1 AND created_at > now() - interval '1 day'`,
        [u.uploaderId],
      );
      const count = Number(used.rows[0]?.count ?? 0);
      const bytes = Number(used.rows[0]?.bytes ?? 0);
      if (count >= caps.uploadsPerDay || bytes + u.size > caps.bytesPerDay) return false;
      await c.query(INSERT_UPLOAD, insertParams(u));
      return true;
    });
  },

  /** The log row of `blobId`, while the report window keeps it. */
  async mediaUpload(blobId: string): Promise<MediaUpload | null> {
    const row = await one<{ blob_id: string; uploader_id: string; delete_hash: Buffer }>(
      `SELECT blob_id, uploader_id, delete_hash
         FROM media_uploads WHERE blob_id = $1 AND expires_at > now()`,
      [blobId],
    );
    return row ? { blobId: row.blob_id, uploaderId: row.uploader_id, deleteHash: row.delete_hash } : null;
  },

  /**
   * The size and hash of a blob `uploaderId` was given a slot for and that
   * was not deleted since: what a report may hand in by its id.
   */
  async ownMediaUpload(uploaderId: string, blobId: string): Promise<{ size: number; sha256: string } | null> {
    const row = await one<{ size: string; sha256: string }>(
      `SELECT size::text AS size, sha256
         FROM media_uploads
        WHERE blob_id = $1 AND uploader_id = $2 AND deleted_at IS NULL AND expires_at > now()`,
      [blobId, uploaderId],
    );
    return row ? { size: Number(row.size), sha256: row.sha256 } : null;
  },

  /** Records that the blob is gone from R2. */
  async markMediaDeleted(blobId: string): Promise<void> {
    await q(`UPDATE media_uploads SET deleted_at = now() WHERE blob_id = $1 AND deleted_at IS NULL`, [blobId]);
  },
};
