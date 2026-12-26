import { q } from "./pg";

/** An account as the admin dashboard lists it. */
export interface AdminUser {
  id: string;
  username: string | null;
  createdAt: Date;
  friends: number;
  /** Reports ever filed against it and not yet expired. */
  reports: number;
  /** Of those, the ones nobody has handled yet. */
  openReports: number;
}

/** A report with both sides named. */
export interface AdminReport {
  id: string;
  createdAt: Date;
  category: string;
  reportedId: string;
  /** The account's username, or the one it had when it was banned. */
  reportedUsername: string | null;
  /** Whether the reported account still exists. */
  reportedExists: boolean;
  reportedBanned: boolean;
  reporterId: string | null;
  reporterUsername: string | null;
  note: string | null;
  excerpt: string | null;
  hasFrame: boolean;
  /** A reported file is attached, sealed to the moderation key. */
  hasEvidence: boolean;
  /** Filed from a group the two were in, not from a conversation between friends. */
  inGroup: boolean;
  /** Reports against the same account, this one included. */
  againstSubject: number;
  handledAt: Date | null;
  disposition: string | null;
}

/** One row of the media upload log, as the review tool's attribution check needs it. */
export interface AdminUpload {
  blobId: string;
  uploaderId: string;
  uploaderUsername: string | null;
  sha256: string;
  size: number;
  createdAt: Date;
  deletedAt: Date | null;
}

export interface AdminBan {
  id: string;
  username: string | null;
  bannedAt: Date;
}

/** One row of the sim node's report: `metrics` is whatever that node wrote. */
export interface AdminSimReport {
  hour: Date;
  sim: string;
  metrics: unknown;
}

export interface AdminStats {
  users: number;
  openReports: number;
  bans: number;
}

/** Page size bounds, so no request can ask for the whole table. */
function bound(n: number, max: number): number {
  return Math.max(1, Math.min(max, Math.floor(n) || 1));
}

/** `s` as a LIKE literal: `%`, `_` and `\` match only themselves. */
function likeLiteral(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const USER_COLUMNS = `
  u.id, u.username::text AS username, u.created_at,
  (SELECT count(*) FROM friendships f WHERE f.id_lo = u.id OR f.id_hi = u.id)::int AS friends,
  (SELECT count(*) FROM reports r WHERE r.reported_id = u.id)::int AS reports,
  (SELECT count(*) FROM reports r WHERE r.reported_id = u.id AND r.handled_at IS NULL)::int AS open_reports`;

type UserRow = {
  id: string;
  username: string | null;
  created_at: Date;
  friends: number;
  reports: number;
  open_reports: number;
};

const toUser = (r: UserRow): AdminUser => ({
  id: r.id,
  username: r.username,
  createdAt: r.created_at,
  friends: r.friends,
  reports: r.reports,
  openReports: r.open_reports,
});

/** Reads for the admin dashboard (src/admin). Writes go through `users` and `reports`. */
export const admin = {
  /** Lapsed reports are deleted first: their 90-day deletion is a published promise. */
  async sweepExpiredReports(): Promise<void> {
    await q(`DELETE FROM reports WHERE expires_at <= now()`);
  },

  async adminStats(): Promise<AdminStats> {
    await admin.sweepExpiredReports();
    const res = await q<{ users: number; open_reports: number; bans: number }>(
      `SELECT (SELECT count(*) FROM users)::int AS users,
              (SELECT count(*) FROM reports WHERE handled_at IS NULL)::int AS open_reports,
              (SELECT count(*) FROM banned_ids)::int AS bans`,
    );
    const r = res.rows[0];
    return { users: r?.users ?? 0, openReports: r?.open_reports ?? 0, bans: r?.bans ?? 0 };
  },

  /**
   * Accounts, newest first. `search` matches the start of a username, case
   * ignored, or the start of an id when it is hex of 8 or more characters.
   */
  async adminUsers(search = "", limit = 50, offset = 0): Promise<AdminUser[]> {
    const s = search.trim().replace(/^@/, "");
    const byId = /^[0-9a-f]{8,64}$/i.test(s);
    const res = await q<UserRow>(
      `SELECT ${USER_COLUMNS}
         FROM users u
        WHERE $1 = ''
           OR u.username::text ILIKE $1 || '%'
           OR ($2 AND u.id LIKE lower($1) || '%')
        ORDER BY u.created_at DESC, u.id
        LIMIT $3 OFFSET $4`,
      [likeLiteral(s), byId, bound(limit, 200), Math.max(0, Math.floor(offset) || 0)],
    );
    return res.rows.map(toUser);
  },

  async adminUser(id: string): Promise<AdminUser | null> {
    const res = await q<UserRow>(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [id]);
    const r = res.rows[0];
    return r ? toUser(r) : null;
  },

  /**
   * Reports with both sides named: open ones oldest first, handled ones newest
   * first, or all of them newest first; optionally one report, or the reports
   * against one account.
   */
  async adminReports(
    filter: { state: "open" | "handled" | "all"; id?: string; reportedId?: string },
    limit = 100,
  ): Promise<AdminReport[]> {
    await admin.sweepExpiredReports();
    const state = filter.state;
    const res = await q<{
      id: string;
      created_at: Date;
      category: string;
      reported_id: string;
      reported_username: string | null;
      reported_exists: boolean;
      reported_banned: boolean;
      reporter_id: string | null;
      reporter_username: string | null;
      reporter_note: string | null;
      message_excerpt: string | null;
      has_frame: boolean;
      has_evidence: boolean;
      in_group: boolean;
      against_subject: number;
      handled_at: Date | null;
      disposition: string | null;
    }>(
      `SELECT r.id::text AS id, r.created_at, r.category,
              r.reported_id, coalesce(ru.username, b.username)::text AS reported_username,
              (ru.id IS NOT NULL) AS reported_exists, (b.id IS NOT NULL) AS reported_banned,
              r.reporter_id, rr.username::text AS reporter_username,
              r.reporter_note, r.message_excerpt, (r.message_frame IS NOT NULL) AS has_frame,
              (r.media_evidence IS NOT NULL) AS has_evidence, (r.group_id IS NOT NULL) AS in_group,
              (SELECT count(*) FROM reports a WHERE a.reported_id = r.reported_id)::int AS against_subject,
              r.handled_at, r.disposition
         FROM reports r
         LEFT JOIN users ru ON ru.id = r.reported_id
         LEFT JOIN banned_ids b ON b.id = r.reported_id
         LEFT JOIN users rr ON rr.id = r.reporter_id
        WHERE ($1 = 'all' OR (r.handled_at IS NULL) = ($1 = 'open'))
          AND ($3::uuid IS NULL OR r.id = $3::uuid)
          AND ($4::text IS NULL OR r.reported_id = $4)
        ORDER BY CASE WHEN $1 = 'open' THEN r.created_at END ASC,
                 CASE WHEN $1 = 'handled' THEN r.handled_at END DESC,
                 r.created_at DESC
        LIMIT $2`,
      [state, bound(limit, 500), filter.id ?? null, filter.reportedId ?? null],
    );
    return res.rows.map((x) => ({
      id: x.id,
      createdAt: x.created_at,
      category: x.category,
      reportedId: x.reported_id,
      reportedUsername: x.reported_username,
      reportedExists: x.reported_exists,
      reportedBanned: x.reported_banned,
      reporterId: x.reporter_id,
      reporterUsername: x.reporter_username,
      note: x.reporter_note,
      excerpt: x.message_excerpt,
      hasFrame: x.has_frame,
      hasEvidence: x.has_evidence,
      inGroup: x.in_group,
      againstSubject: x.against_subject,
      handledAt: x.handled_at,
      disposition: x.disposition,
    }));
  },

  /** A report's sealed file, which only the offline review tool opens. */
  async adminReportEvidence(id: string): Promise<Buffer | null> {
    const res = await q<{ media_evidence: Buffer | null }>(`SELECT media_evidence FROM reports WHERE id = $1::uuid`, [
      id,
    ]);
    return res.rows[0]?.media_evidence ?? null;
  },

  /** The upload log's row for a blob id, while it lasts (90 days). */
  async adminUpload(blobId: string): Promise<AdminUpload | null> {
    const res = await q<{
      blob_id: string;
      uploader_id: string;
      uploader_username: string | null;
      sha256: string;
      size: string;
      created_at: Date;
      deleted_at: Date | null;
    }>(
      `SELECT m.blob_id, m.uploader_id, coalesce(u.username, b.username)::text AS uploader_username,
              m.sha256, m.size::text AS size, m.created_at, m.deleted_at
         FROM media_uploads m
         LEFT JOIN users u ON u.id = m.uploader_id
         LEFT JOIN banned_ids b ON b.id = m.uploader_id
        WHERE m.blob_id = $1 AND m.expires_at > now()`,
      [blobId],
    );
    const x = res.rows[0];
    if (!x) return null;
    return {
      blobId: x.blob_id,
      uploaderId: x.uploader_id,
      uploaderUsername: x.uploader_username,
      sha256: x.sha256,
      size: Number(x.size),
      createdAt: x.created_at,
      deletedAt: x.deleted_at,
    };
  },

  /** Bans, newest first. */
  async adminBans(limit = 200): Promise<AdminBan[]> {
    const res = await q<{ id: string; username: string | null; banned_at: Date }>(
      `SELECT id, username::text AS username, banned_at FROM banned_ids ORDER BY banned_at DESC, id LIMIT $1`,
      [bound(limit, 1000)],
    );
    return res.rows.map((r) => ({ id: r.id, username: r.username, bannedAt: r.banned_at }));
  },

  /** The sim node's reports for the windows starting at or after `since`, newest first. */
  async adminSimReports(since: Date): Promise<AdminSimReport[]> {
    const res = await q<AdminSimReport>(
      `SELECT hour, sim, metrics FROM sim_reports WHERE hour >= $1 ORDER BY hour DESC, sim LIMIT 5000`,
      [since],
    );
    return res.rows;
  },
};
