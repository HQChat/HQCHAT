import * as crypto from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import { q, tx } from "./pg";

/**
 * How long someone who left a group, or was taken out of it, can still
 * report what happened there and be reported for it: as long as an ended
 * friendship's conversation (users.ts ENDED_REPORTABLE_SECONDS).
 */
export const LEFT_REPORTABLE_SECONDS = 30 * 24 * 60 * 60;

/** A member of a group, as every member is shown them. */
export interface GroupMember {
  id: string;
  username: string | null;
  /** The member's topic for this group is `gm/{mailbox_id}`. */
  mailbox_id: string;
}

/** Someone the admin invited who has not answered. */
export interface GroupInvitee {
  id: string;
  username: string | null;
  sent_at: number;
}

/** A row of /groups: a group the caller is in. */
export interface GroupRow {
  id: string;
  version: number;
  /** Null once the admin's account is gone: the group is frozen. */
  admin: string | null;
  members: GroupMember[];
  /** Pending invitations, shown to the admin only. */
  invited?: GroupInvitee[];
}

/** A row of /groups: an invitation waiting for the caller. */
export interface GroupInvitation {
  group: string;
  from: string;
  /** How many members the group has now. */
  members: number;
  sent_at: number;
}

/** A mailbox id that stopped being used, and the member whose topic it named. */
export interface RetiredMailbox {
  userId: string;
  mailboxId: string;
}

/** What a roster change leaves to do at the broker. */
export interface GroupEffects {
  /** Everyone whose /groups answer changed. */
  notify: string[];
  /** Mailboxes to drop the live subscriptions of. */
  retired: RetiredMailbox[];
}

/** Why an admin's request was not carried out, before its subject was looked at. */
export type AdminRefusal =
  /** No such group, or the caller is not in it: one answer for both. */
  | { outcome: "not-found" }
  | { outcome: "not-admin" }
  | { outcome: "frozen" }
  /** The caller's view is old; `version` is the current one. */
  | { outcome: "stale"; version: number };

type Changed<O extends string> = GroupEffects & { outcome: O; version: number };

type Run = <R extends QueryResultRow>(text: string, params: unknown[]) => Promise<{ rows: R[] }>;
const inTx =
  (c: PoolClient): Run =>
  (text, params) =>
    c.query(text, params);

/** 32 random bytes as hex: a group id or a mailbox id. */
const newId = () => crypto.randomBytes(32).toString("hex");

/** SQL: whether `a` and `b` are friends and neither blocked the other. */
const REACHABLE = (a: string, b: string) =>
  `(EXISTS (SELECT 1 FROM friendships f
             WHERE (f.id_lo = ${a} AND f.id_hi = ${b}) OR (f.id_lo = ${b} AND f.id_hi = ${a}))
    AND NOT EXISTS (SELECT 1 FROM blocks k
                     WHERE (k.blocker_id = ${a} AND k.blocked_id = ${b})
                        OR (k.blocker_id = ${b} AND k.blocked_id = ${a})))`;

const SENT_AT = `(EXTRACT(epoch FROM i.created_at) * 1000)::bigint::text AS sent_at`;

/** The groups `myId` is in, or only `groupId`, as `myId` is shown them. Exported for its test. */
export async function rowsFor(run: Run, myId: string, groupId: string | null = null): Promise<GroupRow[]> {
  // One statement, so one moment of the database: members and pending
  // invitations read apart can straddle an accept, and then show an invitee
  // as neither. An admin's app takes that for a decline and never puts them
  // in the roster.
  const res = await run<{
    invited: boolean;
    id: string;
    version: number;
    admin_id: string | null;
    user_id: string;
    username: string | null;
    /** Empty on an invitation: only a member has a mailbox. */
    mailbox_id: string;
    sent_at: string | null;
  }>(
    `SELECT false AS invited, g.id, g.version, g.admin_id, m.user_id, u.username::text AS username,
            m.mailbox_id, NULL::text AS sent_at, g.created_at AS made, m.joined_at AS at
       FROM group_members mine
       JOIN groups g ON g.id = mine.group_id
       JOIN group_members m ON m.group_id = g.id
       LEFT JOIN users u ON u.id = m.user_id
      WHERE mine.user_id = $1 AND ($2::text IS NULL OR g.id = $2)
     UNION ALL
     SELECT true, g.id, g.version, g.admin_id, i.to_id, u.username::text,
            '', ${SENT_AT}, g.created_at, i.created_at
       FROM groups g
       JOIN group_invites i ON i.group_id = g.id
       LEFT JOIN users u ON u.id = i.to_id
      WHERE g.admin_id = $1 AND ($2::text IS NULL OR g.id = $2)
      ORDER BY invited, made, id, at, user_id`,
    [myId, groupId],
  );
  const byId = new Map<string, GroupRow>();
  for (const r of res.rows) {
    if (r.invited) {
      byId.get(r.id)?.invited?.push({ id: r.user_id, username: r.username, sent_at: Number(r.sent_at) });
      continue;
    }
    let g = byId.get(r.id);
    if (!g) {
      g = { id: r.id, version: r.version, admin: r.admin_id, members: [] };
      if (r.admin_id === myId) g.invited = [];
      byId.set(r.id, g);
    }
    g.members.push({ id: r.user_id, username: r.username, mailbox_id: r.mailbox_id });
  }
  return [...byId.values()];
}

async function memberIds(c: PoolClient, groupId: string): Promise<string[]> {
  const res = await c.query<{ user_id: string }>(`SELECT user_id FROM group_members WHERE group_id = $1`, [groupId]);
  return res.rows.map((r) => r.user_id);
}

async function isMember(c: PoolClient, groupId: string, userId: string): Promise<boolean> {
  const res = await c.query(`SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2`, [groupId, userId]);
  return res.rows.length > 0;
}

/**
 * Locks the group for a change by its admin and checks the caller may make
 * it: a member, the admin, and looking at the current version. Every change
 * to a group takes this row lock first, so they happen one at a time.
 */
async function lockAsAdmin(
  c: PoolClient,
  groupId: string,
  callerId: string,
  expected: number,
): Promise<AdminRefusal | null> {
  const g = await c.query<{ admin_id: string | null; version: number }>(
    `SELECT admin_id, version FROM groups WHERE id = $1 FOR UPDATE`,
    [groupId],
  );
  const row = g.rows[0];
  if (!row || !(await isMember(c, groupId, callerId))) return { outcome: "not-found" };
  if (row.admin_id === null) return { outcome: "frozen" };
  if (row.admin_id !== callerId) return { outcome: "not-admin" };
  if (row.version !== expected) return { outcome: "stale", version: row.version };
  return null;
}

/** Deletes every pending invitation of a group and returns who held one. */
async function withdrawInvites(c: PoolClient, groupId: string): Promise<string[]> {
  const res = await c.query<{ to_id: string }>(`DELETE FROM group_invites WHERE group_id = $1 RETURNING to_id`, [
    groupId,
  ]);
  return res.rows.map((r) => r.to_id);
}

/**
 * Takes `userId` out of a group whose row the caller locked. Whoever leaves
 * knows every member's mailbox id, and knowing one is the permission to
 * publish there, so each remaining member gets a new one. The last member
 * out deletes the group. When the one leaving was the admin (they left, or
 * their account is going), the group stays without one and its invitations are withdrawn:
 * nobody is left to send an invitee their first roster.
 *
 * Null when `userId` was not a member; else the effects and the new version
 * (null for a deleted group).
 */
async function depart(
  c: PoolClient,
  groupId: string,
  userId: string,
  wasAdmin: boolean,
): Promise<(GroupEffects & { version: number | null }) | null> {
  const gone = await c.query<{ mailbox_id: string; joined_at: Date }>(
    `DELETE FROM group_members WHERE group_id = $1 AND user_id = $2 RETURNING mailbox_id, joined_at`,
    [groupId, userId],
  );
  if (!gone.rows[0]) return null;
  // One row per member and group: someone who leaves twice keeps the earlier
  // of the two arrivals, so the row covers both of their times there.
  await c.query(
    `INSERT INTO ended_group_members (group_id, user_id, expires_at, joined_at, left_at)
     VALUES ($1, $2, now() + $3::interval, $4, now())
     ON CONFLICT (group_id, user_id) DO UPDATE SET
       expires_at = EXCLUDED.expires_at,
       left_at = EXCLUDED.left_at,
       joined_at = CASE WHEN ended_group_members.expires_at > now()
                        THEN LEAST(ended_group_members.joined_at, EXCLUDED.joined_at)
                        ELSE EXCLUDED.joined_at END`,
    [groupId, userId, `${LEFT_REPORTABLE_SECONDS} seconds`, gone.rows[0].joined_at],
  );
  const rest = await c.query<{ user_id: string; mailbox_id: string }>(
    `SELECT user_id, mailbox_id FROM group_members WHERE group_id = $1 ORDER BY user_id`,
    [groupId],
  );
  const stayed = rest.rows.map((r) => r.user_id);
  const retired = [
    { userId, mailboxId: gone.rows[0].mailbox_id },
    ...rest.rows.map((r) => ({ userId: r.user_id, mailboxId: r.mailbox_id })),
  ];
  if (!stayed.length) {
    const invitees = await withdrawInvites(c, groupId);
    await c.query(`DELETE FROM groups WHERE id = $1`, [groupId]);
    return { notify: [userId, ...invitees], retired, version: null };
  }
  await c.query(
    `UPDATE group_members m SET mailbox_id = n.mailbox_id
       FROM unnest($2::text[], $3::text[]) AS n(user_id, mailbox_id)
      WHERE m.group_id = $1 AND m.user_id = n.user_id`,
    [groupId, stayed, stayed.map(newId)],
  );
  const invitees = wasAdmin ? await withdrawInvites(c, groupId) : [];
  const bumped = await c.query<{ version: number }>(
    `UPDATE groups SET version = version + 1, admin_id = CASE WHEN $2::boolean THEN NULL ELSE admin_id END
      WHERE id = $1 RETURNING version`,
    [groupId, wasAdmin],
  );
  return { notify: [userId, ...stayed, ...invitees], retired, version: bumped.rows[0]?.version ?? null };
}

/**
 * Takes an account that is being deleted, banned or moved out of every group
 * and invitation, in the caller's transaction. The caller holds the account's
 * `users` row lock, as every path that adds a membership does, so none can
 * appear behind this. Groups are locked in id order.
 */
export async function leaveAllGroups(c: PoolClient, userId: string): Promise<GroupEffects> {
  const notify = new Set<string>();
  const retired: RetiredMailbox[] = [];
  const mine = await c.query<{ id: string; admin_id: string | null }>(
    `SELECT g.id, g.admin_id FROM groups g
       JOIN group_members m ON m.group_id = g.id
      WHERE m.user_id = $1
      ORDER BY g.id
        FOR UPDATE OF g`,
    [userId],
  );
  for (const g of mine.rows) {
    const left = await depart(c, g.id, userId, g.admin_id === userId);
    if (!left) continue;
    for (const id of left.notify) notify.add(id);
    retired.push(...left.retired);
  }
  const invites = await c.query<{ to_id: string; from_id: string }>(
    `DELETE FROM group_invites WHERE to_id = $1 OR from_id = $1 RETURNING to_id, from_id`,
    [userId],
  );
  for (const i of invites.rows) notify.add(i.to_id).add(i.from_id);
  notify.delete(userId);
  return { notify: [...notify], retired };
}

/** Group rosters: who is in which group, held for routing only. */
export const groups = {
  /**
   * Who `reporterId` may report for what happened in a group: everyone whose
   * time in it met theirs, themself left out. A time in the group is a
   * membership, or one that ended within the reporting window; a row with no
   * arrival counts from the start. Null when the reporter has no such time,
   * which from outside is a group that does not exist.
   */
  async reportableGroupPeers(groupId: string, reporterId: string): Promise<string[] | null> {
    const res = await q<{ user_id: string }>(
      `WITH spans AS (
         SELECT user_id, joined_at AS since, 'infinity'::timestamptz AS until
           FROM group_members WHERE group_id = $1
         UNION ALL
         SELECT user_id, COALESCE(joined_at, '-infinity'::timestamptz), left_at
           FROM ended_group_members WHERE group_id = $1 AND expires_at > now()
       )
       SELECT DISTINCT p.user_id
         FROM spans r JOIN spans p ON r.since <= p.until AND p.since <= r.until
        WHERE r.user_id = $2`,
      [groupId, reporterId],
    );
    if (!res.rows.length) return null;
    return res.rows.map((r) => r.user_id).filter((id) => id !== reporterId);
  },

  /**
   * Whether `a` may open a session with `b`: they are friends, or members of
   * one group with no block either way. Blocking a friend ends the
   * friendship; a co-member stays in the group, so there the block decides.
   * Someone invited who has not accepted is no member, and nobody reaches
   * themself.
   */
  async canReach(a: string, b: string): Promise<boolean> {
    const res = await q<{ ok: boolean }>(
      `SELECT $1::text <> $2::text
              AND (EXISTS (SELECT 1 FROM friendships f
                            WHERE (f.id_lo = $1 AND f.id_hi = $2) OR (f.id_lo = $2 AND f.id_hi = $1))
                   OR (EXISTS (SELECT 1 FROM group_members x
                                 JOIN group_members y ON y.group_id = x.group_id
                                WHERE x.user_id = $1 AND y.user_id = $2)
                       AND NOT EXISTS (SELECT 1 FROM blocks k
                                        WHERE (k.blocker_id = $1 AND k.blocked_id = $2)
                                           OR (k.blocker_id = $2 AND k.blocked_id = $1)))) AS ok`,
      [a, b],
    );
    return res.rows[0]?.ok === true;
  },

  /** The member whose topic is `gm/{mailboxId}`, or null when no mailbox has that id now. */
  async getMailboxOwner(mailboxId: string): Promise<string | null> {
    const res = await q<{ user_id: string }>(`SELECT user_id FROM group_members WHERE mailbox_id = $1`, [mailboxId]);
    return res.rows[0]?.user_id ?? null;
  },

  /**
   * Creates a group with `creatorId` as its admin and only member, unless
   * they are already in `cap` groups. The account is locked for the check
   * and the insert, so concurrent creates and accepts cannot overshoot.
   */
  async createGroup(creatorId: string, cap: number): Promise<GroupRow | "limit"> {
    return tx(async (c) => {
      const me = await c.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [creatorId]);
      if (!me.rows.length) throw new Error("UNKNOWN_IDENTITY");
      const mine = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM group_members WHERE user_id = $1`, [
        creatorId,
      ]);
      if ((mine.rows[0]?.n ?? 0) >= cap) return "limit";
      const id = newId();
      await c.query(`INSERT INTO groups (id, admin_id) VALUES ($1, $2)`, [id, creatorId]);
      await c.query(`INSERT INTO group_members (group_id, user_id, mailbox_id) VALUES ($1, $2, $3)`, [
        id,
        creatorId,
        newId(),
      ]);
      const [group] = await rowsFor(inTx(c), creatorId, id);
      if (!group) throw new Error("the new group has no row");
      return group;
    });
  },

  /** The groups `myId` is in and the invitations waiting for them. */
  async listGroups(myId: string): Promise<{ groups: GroupRow[]; invites: GroupInvitation[] }> {
    // An invitation from someone who has stopped being a friend, or with a
    // block either way, could not be accepted: it is not shown.
    const invites = await q<{ group_id: string; from_id: string; members: number; sent_at: string }>(
      `SELECT i.group_id, i.from_id, ${SENT_AT},
              (SELECT count(*)::int FROM group_members m WHERE m.group_id = i.group_id) AS members
         FROM group_invites i
        WHERE i.to_id = $1 AND ${REACHABLE("i.to_id", "i.from_id")}
        ORDER BY i.created_at, i.group_id`,
      [myId],
    );
    return {
      groups: await rowsFor(q, myId),
      invites: invites.rows.map((r) => ({
        group: r.group_id,
        from: r.from_id,
        members: r.members,
        sent_at: Number(r.sent_at),
      })),
    };
  },

  /**
   * Invites `toId` (null: nobody the server knows) to a group. Only a friend
   * of the admin with no block either way, and only while members and pending
   * invitations together are under `cap`. Inviting twice is one invitation.
   */
  async inviteToGroup(
    adminId: string,
    groupId: string,
    toId: string | null,
    expected: number,
    cap: number,
  ): Promise<Changed<"invited"> | AdminRefusal | { outcome: "not-friends" | "already-member" | "full" }> {
    return tx(async (c) => {
      // The invitee's account first, the group second, the order every path
      // that holds both uses: an account that is going takes its invitations
      // with it, and none is written behind it.
      const invitee = toId ? await c.query(`SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE`, [toId]) : null;
      const refused = await lockAsAdmin(c, groupId, adminId, expected);
      if (refused) return refused;
      if (!toId || !invitee?.rows.length) return { outcome: "not-friends" };
      if (await isMember(c, groupId, toId)) return { outcome: "already-member" };
      const reach = await c.query<{ ok: boolean }>(`SELECT ${REACHABLE("$1::text", "$2::text")} AS ok`, [
        adminId,
        toId,
      ]);
      if (!reach.rows[0]?.ok) return { outcome: "not-friends" };
      const again = await c.query(
        `UPDATE group_invites SET created_at = now(), from_id = $3 WHERE group_id = $1 AND to_id = $2`,
        [groupId, toId, adminId],
      );
      if (!again.rowCount) {
        const size = await c.query<{ n: number }>(
          `SELECT (SELECT count(*) FROM group_members WHERE group_id = $1)::int
                + (SELECT count(*) FROM group_invites WHERE group_id = $1)::int AS n`,
          [groupId],
        );
        if ((size.rows[0]?.n ?? 0) >= cap) return { outcome: "full" };
        await c.query(`INSERT INTO group_invites (group_id, to_id, from_id) VALUES ($1, $2, $3)`, [
          groupId,
          toId,
          adminId,
        ]);
      }
      return { outcome: "invited", version: expected, notify: [toId, adminId], retired: [] };
    });
  },

  /**
   * Accepts an invitation, making `myId` a member, unless they are already in
   * `cap` groups. A refused accept leaves the invitation in place. The
   * account is locked first and the group second, the order every path that
   * holds both uses.
   */
  async acceptGroupInvite(
    myId: string,
    groupId: string,
    cap: number,
  ): Promise<(GroupEffects & { outcome: "accepted"; group: GroupRow }) | { outcome: "not-found" | "limit" }> {
    return tx(async (c) => {
      const me = await c.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [myId]);
      if (!me.rows.length) return { outcome: "not-found" };
      const g = await c.query<{ admin_id: string | null }>(`SELECT admin_id FROM groups WHERE id = $1 FOR UPDATE`, [
        groupId,
      ]);
      const invite = await c.query<{ from_id: string }>(
        `SELECT i.from_id FROM group_invites i
          WHERE i.group_id = $1 AND i.to_id = $2 AND ${REACHABLE("i.to_id", "i.from_id")}`,
        [groupId, myId],
      );
      // Only the admin can send the invitee the roster that makes them a member.
      const from = invite.rows[0]?.from_id;
      if (!g.rows[0] || !from || from !== g.rows[0].admin_id) return { outcome: "not-found" };
      const mine = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM group_members WHERE user_id = $1`, [
        myId,
      ]);
      if ((mine.rows[0]?.n ?? 0) >= cap) return { outcome: "limit" };
      await c.query(`DELETE FROM group_invites WHERE group_id = $1 AND to_id = $2`, [groupId, myId]);
      await c.query(`INSERT INTO group_members (group_id, user_id, mailbox_id) VALUES ($1, $2, $3)`, [
        groupId,
        myId,
        newId(),
      ]);
      await c.query(`UPDATE groups SET version = version + 1 WHERE id = $1`, [groupId]);
      const [group] = await rowsFor(inTx(c), myId, groupId);
      if (!group) throw new Error("the joined group has no row");
      return { outcome: "accepted", group, notify: group.members.map((m) => m.id), retired: [] };
    });
  },

  /** Declines an invitation `myId` received. */
  async declineGroupInvite(
    myId: string,
    groupId: string,
  ): Promise<(GroupEffects & { outcome: "declined" }) | { outcome: "not-found" }> {
    const res = await q<{ from_id: string }>(
      `DELETE FROM group_invites WHERE group_id = $1 AND to_id = $2 RETURNING from_id`,
      [groupId, myId],
    );
    const from = res.rows[0]?.from_id;
    return from ? { outcome: "declined", notify: [from, myId], retired: [] } : { outcome: "not-found" };
  },

  /** Withdraws an invitation the admin sent. */
  async cancelGroupInvite(
    adminId: string,
    groupId: string,
    toId: string | null,
    expected: number,
  ): Promise<Changed<"cancelled"> | AdminRefusal | { outcome: "no-invitation" }> {
    return tx(async (c) => {
      const refused = await lockAsAdmin(c, groupId, adminId, expected);
      if (refused) return refused;
      const res = await c.query(`DELETE FROM group_invites WHERE group_id = $1 AND to_id = $2`, [groupId, toId]);
      if (!toId || !res.rowCount) return { outcome: "no-invitation" };
      return { outcome: "cancelled", version: expected, notify: [toId, adminId], retired: [] };
    });
  },

  /** Removes a member other than the admin, and retires every mailbox id they knew. */
  async removeGroupMember(
    adminId: string,
    groupId: string,
    memberId: string | null,
    expected: number,
  ): Promise<Changed<"removed"> | AdminRefusal | { outcome: "self" } | { outcome: "no-member" }> {
    return tx(async (c) => {
      const refused = await lockAsAdmin(c, groupId, adminId, expected);
      if (refused) return refused;
      if (memberId === adminId) return { outcome: "self" };
      const left = memberId ? await depart(c, groupId, memberId, false) : null;
      if (!left || left.version === null) return { outcome: "no-member" };
      return { outcome: "removed", version: left.version, notify: left.notify, retired: left.retired };
    });
  },

  /**
   * Takes `myId` out of a group. When its admin leaves others behind, the
   * group stays without one, as when an admin's account goes; the last
   * member out deletes it.
   */
  async leaveGroup(
    myId: string,
    groupId: string,
  ): Promise<(GroupEffects & { outcome: "left" }) | { outcome: "not-found" }> {
    return tx(async (c) => {
      const g = await c.query<{ admin_id: string | null }>(`SELECT admin_id FROM groups WHERE id = $1 FOR UPDATE`, [
        groupId,
      ]);
      // An admin may leave like anyone: the role can be handed to a member
      // who did not ask for it, and nobody is kept in a group by it.
      const left = g.rows[0] ? await depart(c, groupId, myId, g.rows[0].admin_id === myId) : null;
      if (!left) return { outcome: "not-found" };
      return { outcome: "left", notify: left.notify, retired: left.retired };
    });
  },

  /**
   * Makes another member the admin. The invitations the former admin sent
   * are withdrawn: an invitee takes a first roster only from the friend who
   * invited them, and only the admin sends one.
   */
  async handOverGroup(
    adminId: string,
    groupId: string,
    toId: string | null,
    expected: number,
  ): Promise<Changed<"handed-over"> | AdminRefusal | { outcome: "self" } | { outcome: "no-member" }> {
    return tx(async (c) => {
      const refused = await lockAsAdmin(c, groupId, adminId, expected);
      if (refused) return refused;
      if (toId === adminId) return { outcome: "self" };
      if (!toId || !(await isMember(c, groupId, toId))) return { outcome: "no-member" };
      await c.query(`UPDATE groups SET admin_id = $2, version = version + 1 WHERE id = $1`, [groupId, toId]);
      const invitees = await withdrawInvites(c, groupId);
      return {
        outcome: "handed-over",
        version: expected + 1,
        notify: [...(await memberIds(c, groupId)), ...invitees],
        retired: [],
      };
    });
  },
};
