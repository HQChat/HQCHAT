import { one, q } from "./pg";

/** A row of the upload log. */
export interface MediaUpload {
  blobId: string;
  uploaderId: string;
  deleteHash: Buffer;
  deleted: boolean;
}

/** The media upload log (012_media_uploads.sql). */
export const media = {
  /** Records a signed upload slot. */
  async recordMediaUpload(u: {
    blobId: string;
    uploaderId: string;
    sha256: string;
    size: number;
    deleteHash: Buffer;
  }): Promise<void> {
    await q(
      `INSERT INTO media_uploads (blob_id, uploader_id, sha256, size, delete_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [u.blobId, u.uploaderId, u.sha256, u.size, u.deleteHash],
    );
  },

  /** Slots and bytes an account was given in the last day. */
  async mediaUsageToday(uploaderId: string): Promise<{ count: number; bytes: number }> {
    const row = await one<{ count: string; bytes: string }>(
      `SELECT count(*)::text AS count, coalesce(sum(size), 0)::text AS bytes
         FROM media_uploads
        WHERE uploader_id = $1 AND created_at > now() - interval '1 day'`,
      [uploaderId],
    );
    return { count: Number(row?.count ?? 0), bytes: Number(row?.bytes ?? 0) };
  },

  /** The log row of `blobId`, while the report window keeps it. */
  async mediaUpload(blobId: string): Promise<MediaUpload | null> {
    const row = await one<{ blob_id: string; uploader_id: string; delete_hash: Buffer; deleted_at: Date | null }>(
      `SELECT blob_id, uploader_id, delete_hash, deleted_at
         FROM media_uploads WHERE blob_id = $1 AND expires_at > now()`,
      [blobId],
    );
    return row
      ? { blobId: row.blob_id, uploaderId: row.uploader_id, deleteHash: row.delete_hash, deleted: !!row.deleted_at }
      : null;
  },

  /** Records that the blob is gone from R2. */
  async markMediaDeleted(blobId: string): Promise<void> {
    await q(`UPDATE media_uploads SET deleted_at = now() WHERE blob_id = $1 AND deleted_at IS NULL`, [blobId]);
  },
};
