import { one, q } from "./pg";

export const REPORT_CATEGORIES = ["spam", "harassment", "sexual", "violence", "csae", "other"] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/** Content reports and their dispositions. */
export const reports = {
  /** Files a report and returns its id. */
  async createReport(r: {
    reporterId: string;
    reportedId: string;
    /** The conversation two friends share, or the group it happened in: one of the two. */
    conversationId?: string | null;
    groupId?: string | null;
    category: ReportCategory;
    note?: string | null;
    excerpt?: string | null;
    frame?: Buffer | null;
    messageId?: string | null;
    evidence?: Buffer | null;
  }): Promise<string> {
    const row = await one<{ id: string }>(
      `INSERT INTO reports (reporter_id, reported_id, conversation_id, category,
                            reporter_note, message_excerpt, message_frame, message_id, media_evidence, group_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id::text AS id`,
      [
        r.reporterId,
        r.reportedId,
        r.conversationId ?? null,
        r.category,
        r.note ?? null,
        r.excerpt ?? null,
        r.frame ?? null,
        r.messageId ?? null,
        r.evidence ?? null,
        r.groupId ?? null,
      ],
    );
    if (!row) throw new Error("report insert returned no id");
    return row.id;
  },

  /**
   * Whether `bytes` more of reported files may be stored for `reporterId`:
   * "ok", or the allowance that is spent, the reporter's for the day or the
   * store's. The lengths come from the rows' headers; no file is read.
   */
  async evidenceRoom(
    reporterId: string,
    bytes: number,
    perDay: number,
    kept: number,
  ): Promise<"ok" | "reporter" | "store"> {
    const row = await one<{ mine: string; stored: string }>(
      `SELECT COALESCE(SUM(octet_length(media_evidence))
                FILTER (WHERE reporter_id = $1 AND created_at > now() - interval '1 day'), 0)::text AS mine,
              COALESCE(SUM(octet_length(media_evidence)), 0)::text AS stored
         FROM reports WHERE media_evidence IS NOT NULL`,
      [reporterId],
    );
    if (Number(row?.mine) + bytes > perDay) return "reporter";
    return Number(row?.stored) + bytes > kept ? "store" : "ok";
  },

  /** Unhandled reports, oldest first, after purging expired ones. */
  async listOpenReports(limit = 100): Promise<
    Array<{
      id: string;
      reporterId: string | null;
      reportedId: string;
      /** Unset for a report from a group. */
      conversationId: string | null;
      /** Set for a report from a group. */
      groupId: string | null;
      category: string;
      note: string | null;
      excerpt: string | null;
      hasFrame: boolean;
      hasEvidence: boolean;
      messageId: string | null;
      createdAt: string;
      againstSubject: number;
    }>
  > {
    await q(`DELETE FROM reports WHERE expires_at <= now()`);
    const res = await q<{
      id: string;
      reporter_id: string | null;
      reported_id: string;
      conversation_id: string | null;
      group_id: string | null;
      category: string;
      reporter_note: string | null;
      message_excerpt: string | null;
      has_frame: boolean;
      has_evidence: boolean;
      message_id: string | null;
      created_at: string;
      against_subject: number;
    }>(
      `SELECT r.id::text AS id, r.reporter_id, r.reported_id, r.conversation_id, r.group_id, r.category,
              r.reporter_note, r.message_excerpt, (r.message_frame IS NOT NULL) AS has_frame,
              (r.media_evidence IS NOT NULL) AS has_evidence, r.message_id, r.created_at::text AS created_at,
              (SELECT count(*) FROM reports a WHERE a.reported_id = r.reported_id)::int AS against_subject
         FROM reports r
        WHERE r.handled_at IS NULL
        ORDER BY r.created_at
        LIMIT $1`,
      [Math.max(1, Math.min(1000, Math.floor(limit)))],
    );
    return res.rows.map((x) => ({
      id: x.id,
      reporterId: x.reporter_id,
      reportedId: x.reported_id,
      conversationId: x.conversation_id,
      groupId: x.group_id,
      category: x.category,
      note: x.reporter_note,
      excerpt: x.message_excerpt,
      hasFrame: x.has_frame,
      hasEvidence: x.has_evidence,
      messageId: x.message_id,
      createdAt: x.created_at,
      againstSubject: x.against_subject,
    }));
  },

  /** Records a decision on an open report; returns the reported id, or null when the report is not open. */
  async resolveReport(id: string, disposition: string): Promise<string | null> {
    const res = await q<{ reported_id: string }>(
      `UPDATE reports SET handled_at = now(), disposition = $2
        WHERE id = $1::uuid AND handled_at IS NULL RETURNING reported_id`,
      [id, disposition],
    );
    return res.rows[0]?.reported_id ?? null;
  },
};
