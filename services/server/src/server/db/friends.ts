import { one, q, tx } from "./pg";

import { ENDED_REPORTABLE_SECONDS, users } from "./users";

/** A row of /friends. */
export interface FriendRow {
  id: string;
  username: string | null;
  convo_id: string;
  handshake_id: string;
  was: string | null;
  /** Both members' clients follow the lanes: each writes on their own. */
  split: boolean;
}

/** The random MQTT topic ids of one friendship. */
export interface FriendshipTopics {
  convoId: string;
  handshakeId: string;
}

function pair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** The friend graph: invites, friendships with their topic ids, and blocks. */
export const friends = {
  /** Sends a friend invite. Throws `NOT_FOUND`, `SELF_INVITE` or `ALREADY_FRIENDS`. */
  async invite(fromId: string, toIdentifier: string): Promise<string> {
    const toId = await users.resolveToId(toIdentifier);
    if (toId === fromId) throw new Error("SELF_INVITE");
    if (!toId || !(await one(`SELECT 1 FROM users WHERE id = $1`, [toId]))) throw new Error("NOT_FOUND");
    if (await friends.areFriends(fromId, toId)) throw new Error("ALREADY_FRIENDS");
    await q(
      `INSERT INTO invites (to_id, from_id) VALUES ($1, $2)
       ON CONFLICT (to_id, from_id) DO UPDATE SET created_at = now()`,
      [toId, fromId],
    );
    return toId;
  },

  /** Withdraws an invite `fromId` sent. */
  async cancelInvite(fromId: string, toId: string): Promise<boolean> {
    const res = await q(`DELETE FROM invites WHERE to_id = $1 AND from_id = $2`, [toId, fromId]);
    return (res.rowCount ?? 0) > 0;
  },

  /** Declines an invite `myId` received. */
  async declineInvite(myId: string, fromId: string): Promise<boolean> {
    const res = await q(`DELETE FROM invites WHERE to_id = $1 AND from_id = $2`, [myId, fromId]);
    return (res.rowCount ?? 0) > 0;
  },

  /** Invites waiting for `myId`, oldest first. */
  async getMyInvites(myId: string): Promise<Array<{ id: string; username: string | null; sent_at: number }>> {
    const res = await q<{ id: string; username: string | null; sent_at: string }>(
      `SELECT i.from_id AS id, u.username::text AS username,
              (EXTRACT(epoch FROM i.created_at) * 1000)::bigint::text AS sent_at
         FROM invites i LEFT JOIN users u ON u.id = i.from_id
        WHERE i.to_id = $1
        ORDER BY i.created_at`,
      [myId],
    );
    return res.rows.map((r) => ({ id: r.id, username: r.username, sent_at: Number(r.sent_at) }));
  },

  /**
   * Accepts a pending invite, creating the friendship, unless either side
   * already has `cap` friends. Both accounts are locked for the check and the
   * insert, so concurrent accepts cannot overshoot the cap. A refused accept
   * leaves the invite in place.
   */
  async acceptInvite(
    fromId: string,
    myId: string,
    cap: number,
  ): Promise<"accepted" | "no-invite" | "full" | "peer-full"> {
    return tx(async (c) => {
      await c.query(`SELECT 1 FROM users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`, [[myId, fromId]]);
      const counts = await c.query<{ id: string; n: number }>(
        `SELECT u.id, (SELECT count(*)::int FROM friendships f WHERE f.id_lo = u.id OR f.id_hi = u.id) AS n
           FROM unnest($1::text[]) AS u(id)`,
        [[myId, fromId]],
      );
      const friendsOf = (id: string) => counts.rows.find((r) => r.id === id)?.n ?? 0;
      if (friendsOf(myId) >= cap) return "full";
      if (friendsOf(fromId) >= cap) return "peer-full";
      const taken = await c.query(`DELETE FROM invites WHERE to_id = $1 AND from_id = $2`, [myId, fromId]);
      if (!taken.rowCount) return "no-invite";
      const [lo, hi] = pair(myId, fromId);
      await c.query(`INSERT INTO friendships (id_lo, id_hi) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [lo, hi]);
      return "accepted";
    });
  },

  /** Creates a friendship directly (the onboarding bot). Idempotent. */
  async createFriendship(a: string, b: string): Promise<void> {
    const [lo, hi] = pair(a, b);
    await q(`INSERT INTO friendships (id_lo, id_hi) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [lo, hi]);
  },

  /**
   * Every friend of `myId` with the friendship's topic ids, the id a
   * friend's account had before it moved to protocol v3 (`was`, else null),
   * and whether the two write each on their own lane (`split`).
   */
  async getFriendsList(myId: string): Promise<FriendRow[]> {
    const res = await q<FriendRow>(
      `SELECT peer.id, u.username::text AS username, f.convo_id, f.handshake_id, u.legacy_id AS was,
              (COALESCE(me.follows_lanes, false) AND COALESCE(u.follows_lanes, false)) AS split
         FROM friendships f
         CROSS JOIN LATERAL (SELECT CASE WHEN f.id_lo = $1 THEN f.id_hi ELSE f.id_lo END AS id) peer
         LEFT JOIN users u ON u.id = peer.id
         LEFT JOIN users me ON me.id = $1
        WHERE f.id_lo = $1 OR f.id_hi = $1`,
      [myId],
    );
    return res.rows;
  },

  async getFriendshipTopics(a: string, b: string): Promise<FriendshipTopics | null> {
    const [lo, hi] = pair(a, b);
    const row = await one<{ convo_id: string; handshake_id: string }>(
      `SELECT convo_id, handshake_id FROM friendships WHERE id_lo = $1 AND id_hi = $2`,
      [lo, hi],
    );
    return row ? { convoId: row.convo_id, handshakeId: row.handshake_id } : null;
  },

  async countFriends(myId: string): Promise<number> {
    const row = await one<{ n: number }>(`SELECT count(*)::int AS n FROM friendships WHERE id_lo = $1 OR id_hi = $1`, [
      myId,
    ]);
    return row?.n ?? 0;
  },

  async areFriends(a: string, b: string): Promise<boolean> {
    const [lo, hi] = pair(a, b);
    return (await one(`SELECT 1 FROM friendships WHERE id_lo = $1 AND id_hi = $2`, [lo, hi])) !== null;
  },

  /**
   * Ends a friendship and returns the topic ids it retired, or null when there
   * was none. The conversation stays reportable by either member for
   * ENDED_REPORTABLE_SECONDS (`reportableMembers`).
   */
  async removeFriendship(a: string, b: string): Promise<FriendshipTopics | null> {
    const [lo, hi] = pair(a, b);
    const row = await one<{ convo_id: string; handshake_id: string }>(
      `WITH ended AS (
         DELETE FROM friendships WHERE id_lo = $1 AND id_hi = $2 RETURNING id_lo, id_hi, convo_id, handshake_id
       ),
       kept AS (
         INSERT INTO ended_friendships (convo_id, id_lo, id_hi, expires_at)
         SELECT convo_id, id_lo, id_hi, now() + $3::interval FROM ended
         ON CONFLICT (convo_id) DO NOTHING
       )
       SELECT convo_id, handshake_id FROM ended`,
      [lo, hi, `${ENDED_REPORTABLE_SECONDS} seconds`],
    );
    return row ? { convoId: row.convo_id, handshakeId: row.handshake_id } : null;
  },

  /**
   * The two members of conversation `convoId` for a report: the live
   * friendship, or one that ended within ENDED_REPORTABLE_SECONDS.
   */
  async reportableMembers(convoId: string): Promise<string[]> {
    const row = await one<{ id_lo: string; id_hi: string }>(
      `SELECT id_lo, id_hi FROM friendships WHERE convo_id = $1
       UNION ALL
       SELECT id_lo, id_hi FROM ended_friendships WHERE convo_id = $1 AND expires_at > now()
       LIMIT 1`,
      [convoId],
    );
    return row ? [row.id_lo, row.id_hi] : [];
  },

  /** The two members of the friendship whose conversation topic is `cv/{convoId}`. */
  async getTopicMembers(convoId: string): Promise<string[]> {
    const row = await one<{ id_lo: string; id_hi: string }>(
      `SELECT id_lo, id_hi FROM friendships WHERE convo_id = $1`,
      [convoId],
    );
    return row ? [row.id_lo, row.id_hi] : [];
  },

  async block(blockerId: string, blockedId: string): Promise<void> {
    await q(`INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
      blockerId,
      blockedId,
    ]);
  },

  async unblock(blockerId: string, blockedId: string): Promise<boolean> {
    const res = await q(`DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2`, [blockerId, blockedId]);
    return (res.rowCount ?? 0) > 0;
  },

  /** Whether either party blocked the other. */
  async isBlocked(a: string, b: string): Promise<boolean> {
    const row = await one(
      `SELECT 1 FROM blocks
        WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
      [a, b],
    );
    return row !== null;
  },

  async blockedIds(myId: string): Promise<string[]> {
    const res = await q<{ blocked_id: string }>(
      `SELECT blocked_id FROM blocks WHERE blocker_id = $1 ORDER BY created_at`,
      [myId],
    );
    return res.rows.map((r) => r.blocked_id);
  },
};
