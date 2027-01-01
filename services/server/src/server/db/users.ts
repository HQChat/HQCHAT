import { isPeerId } from "@hqchat/common/core";
import type { PoolClient } from "pg";
import { type GroupEffects, leaveAllGroups } from "./groups";
import { one, q, tx } from "./pg";

/** An identity record, as hex and a number: what a v3 id is the digest of. */
export interface IdentityRecord {
  publicKey: string;
  prekeyRoot: string;
  /** Unix seconds; at most 2^53 - 1, so a JS number holds it exactly. */
  epoch: number;
}

/** How long an ended friendship's conversation can still be reported. */
export const ENDED_REPORTABLE_SECONDS = 30 * 24 * 60 * 60;

/** What `ensureUser` did with a v2 account of the same key, if there was one. */
export interface Moved {
  /** The account's v2 id, deleted by the move. */
  from: string;
  /** Its friends, whose clients have to read /friends again. */
  friends: string[];
  /** What leaving the groups its v2 id was in leaves to do at the broker. */
  groups: GroupEffects;
}

const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "root",
  "system",
  "support",
  "help",
  "contact",
  "info",
  "security",
  "test",
  "tester",
  "bot",
  "moderator",
  "mod",
  "staff",
  "team",
  "owner",
  "founder",
  "helper",
  "hqchat",
  "frnca",
  "frncaa",
]);

/**
 * Deletes everything stored about an account, except reports filed against it
 * and blocks other users placed on it: those are the other users' data, and
 * dropping them would let a blocked account lift every block on it by
 * deleting itself and signing back in with the same key.
 *
 * The account leaves its groups as a member who left would, and a group it
 * was the admin of stays, frozen. Returns what that leaves to do at the broker.
 */
async function deleteAccountRows(c: PoolClient, id: string): Promise<GroupEffects> {
  // Joining a group locks this row first: no membership can appear behind the delete.
  await c.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [id]);
  const left = await leaveAllGroups(c, id);
  // After leaving, which records each group left: nothing is kept of where a deleted account was.
  await c.query(`DELETE FROM ended_group_members WHERE user_id = $1`, [id]);
  await c.query(`DELETE FROM friendships WHERE id_lo = $1 OR id_hi = $1`, [id]);
  await c.query(`DELETE FROM ended_friendships WHERE id_lo = $1 OR id_hi = $1`, [id]);
  await c.query(`DELETE FROM invites WHERE to_id = $1 OR from_id = $1`, [id]);
  await c.query(`DELETE FROM mqtt_session_keys WHERE id = $1`, [id]);
  await c.query(`DELETE FROM sessions WHERE id = $1`, [id]);
  await c.query(`DELETE FROM active_today WHERE id = $1`, [id]);
  await c.query(`DELETE FROM push_tokens WHERE id = $1`, [id]);
  await c.query(`DELETE FROM prekeys_medium WHERE id = $1`, [id]);
  await c.query(`DELETE FROM prekeys_onetime WHERE id = $1`, [id]);
  await c.query(`DELETE FROM blocks WHERE blocker_id = $1`, [id]);
  await c.query(`UPDATE reports SET reporter_id = NULL WHERE reporter_id = $1`, [id]);
  await c.query(`DELETE FROM users WHERE id = $1`, [id]);
  return left;
}

/** `a` and `b` in the order the friendship tables keep them. */
const LO = (a: string, b: string) => `CASE WHEN ${a} COLLATE "C" < ${b} COLLATE "C" THEN ${a} ELSE ${b} END`;
const HI = (a: string, b: string) => `CASE WHEN ${a} COLLATE "C" < ${b} COLLATE "C" THEN ${b} ELSE ${a} END`;

/**
 * Drops what says `a` and `b`, two ids of one account, are friends, were
 * friends, invited or blocked each other. A report of one by the other is
 * kept, as a report whose reporter's account was deleted is.
 */
async function dropRowsBetween(c: PoolClient, a: string, b: string): Promise<void> {
  const pairs: Array<[table: string, one: string, other: string]> = [
    ["friendships", "id_lo", "id_hi"],
    ["ended_friendships", "id_lo", "id_hi"],
    ["invites", "to_id", "from_id"],
    ["blocks", "blocker_id", "blocked_id"],
  ];
  for (const [table, one, other] of pairs) {
    await c.query(`DELETE FROM ${table} WHERE (${one} = $1 AND ${other} = $2) OR (${one} = $2 AND ${other} = $1)`, [
      a,
      b,
    ]);
  }
  await c.query(
    `UPDATE reports SET reporter_id = NULL
      WHERE (reporter_id = $1 AND reported_id = $2) OR (reporter_id = $2 AND reported_id = $1)`,
    [a, b],
  );
}

/**
 * Moves the account of v2 id `from` to v3 id `to`, whose row was just added
 * with the same key, and deletes `from`. Kept: the handle, the creation date,
 * friendships, invites, blocks either way, reports either way and ended
 * friendships. Dropped: what only the old id could use (prekeys, sessions,
 * MQTT keys, push tokens, open challenges).
 *
 * A moved friendship gets new topic ids: the friend's client keeps the old
 * contact read-only beside the new one, and two contacts must never share a
 * topic. The old conversation stays reportable as an ended friendship.
 *
 * Group invitations follow the account as friend invites do. Memberships do
 * not: a member is whoever the admin's sealed roster names, and none named
 * the new id, so the old id leaves its groups as a deleted account would.
 *
 * The new id may have rows already: nothing here stops one being written
 * about an id with no account yet, and a server told the helper bot's next
 * id ahead of the bot once befriended every sign-in to it, the bot's own
 * under its old id among them. A row that names both ids (the account as its
 * own friend) is dropped, a report keeping all but its reporter; where both
 * ids have the same row, the new id's stays. Moved as they are, either would
 * break a rule of its table, and the account could never sign in again.
 */
async function moveAccount(c: PoolClient, from: string, to: string): Promise<Omit<Moved, "from">> {
  const old = await c.query<{ username: string | null; created_at: Date }>(
    `SELECT username::text AS username, created_at FROM users WHERE id = $1`,
    [from],
  );
  // The handle is unique: off the old row before it goes on the new one.
  await c.query(`UPDATE users SET username = NULL WHERE id = $1`, [from]);
  await c.query(`UPDATE users SET username = $2, created_at = $3, legacy_id = $4 WHERE id = $1`, [
    to,
    old.rows[0]?.username ?? null,
    old.rows[0]?.created_at ?? new Date(),
    from,
  ]);

  await dropRowsBetween(c, from, to);

  const other = `CASE WHEN id_lo = $1 THEN id_hi ELSE id_lo END`;
  const moved = await c.query<{ friend: string }>(
    `WITH gone AS (
       DELETE FROM friendships WHERE id_lo = $1 OR id_hi = $1
       RETURNING ${other} AS friend, convo_id, created_at
     ),
     kept AS (
       INSERT INTO ended_friendships (convo_id, id_lo, id_hi, expires_at)
       SELECT convo_id, ${LO("friend", "$2")}, ${HI("friend", "$2")}, now() + $3::interval FROM gone
       ON CONFLICT (convo_id) DO NOTHING
     ),
     added AS (
       INSERT INTO friendships (id_lo, id_hi, created_at)
       SELECT ${LO("friend", "$2")}, ${HI("friend", "$2")}, created_at FROM gone
       ON CONFLICT (id_lo, id_hi) DO NOTHING
     )
     SELECT friend FROM gone`,
    [from, to, `${ENDED_REPORTABLE_SECONDS} seconds`],
  );
  await c.query(
    `UPDATE ended_friendships SET id_lo = ${LO(other, "$2")}, id_hi = ${HI(other, "$2")}
      WHERE id_lo = $1 OR id_hi = $1`,
    [from, to],
  );
  // A key of each of these tables holds the account's id: the old id's row
  // goes where the new id has the same one, and moves otherwise.
  const keyed: Array<[table: string, mine: string, rest: string]> = [
    ["invites", "to_id", "from_id"],
    ["invites", "from_id", "to_id"],
    ["group_invites", "to_id", "group_id"],
    ["blocks", "blocker_id", "blocked_id"],
    ["blocks", "blocked_id", "blocker_id"],
  ];
  for (const [table, mine, rest] of keyed) {
    await c.query(
      `DELETE FROM ${table} o WHERE o.${mine} = $1
          AND EXISTS (SELECT 1 FROM ${table} n WHERE n.${mine} = $2 AND n.${rest} = o.${rest})`,
      [from, to],
    );
    await c.query(`UPDATE ${table} SET ${mine} = $2 WHERE ${mine} = $1`, [from, to]);
  }
  const groups = await leaveAllGroups(c, from);
  await c.query(`UPDATE reports SET reporter_id = $2 WHERE reporter_id = $1`, [from, to]);
  await c.query(`UPDATE reports SET reported_id = $2 WHERE reported_id = $1`, [from, to]);
  for (const table of [
    "sessions",
    "mqtt_session_keys",
    "auth_challenges",
    "push_tokens",
    "prekeys_medium",
    "prekeys_onetime",
    "active_today",
    "users",
  ]) {
    await c.query(`DELETE FROM ${table} WHERE id = $1`, [from]);
  }
  return { friends: moved.rows.map((r) => r.friend), groups };
}

/** The helper bot's earlier account, once `recordBot` found the bot under another one. */
export type EarlierBot =
  | {
      id: string;
      retired: true;
      /** Its friends, with the topics each friendship had. */
      friends: Array<{ id: string; convo_id: string; handshake_id: string }>;
      groups: GroupEffects;
    }
  | { id: string; retired: false };

/** Accounts: identities, usernames, account deletion and bans. */
export const users = {
  /**
   * Records an identity: its id and the record it is the digest of. Idempotent.
   * Throws `BANNED` for an id an operator banned, and records nothing.
   *
   * The first time a key signs in under protocol v3, the account its v2 id
   * holds moves to the new id in the same transaction (`moveAccount`).
   */
  async ensureUser(id: string, record: IdentityRecord): Promise<Moved | null> {
    const pk = record.publicKey.toLowerCase();
    return tx(async (c) => {
      const res = await c.query(
        `INSERT INTO users (id, identity_pk, prekey_root, epoch)
         SELECT $1, $2, $3, $4
          WHERE NOT EXISTS (SELECT 1 FROM banned_ids WHERE id = $1 OR id = encode(pk_digest($2), 'hex'))
         ON CONFLICT (id) DO NOTHING`,
        [id, pk, record.prekeyRoot.toLowerCase(), record.epoch],
      );
      if (!res.rowCount) {
        if (await users.isBanned(id, pk)) throw new Error("BANNED");
        return null;
      }
      const legacy = await c.query<{ id: string }>(
        `SELECT id FROM users WHERE id = encode(pk_digest($1), 'hex') AND prekey_root IS NULL FOR UPDATE`,
        [pk],
      );
      const from = legacy.rows[0]?.id;
      if (!from) return null;
      return { from, ...(await moveAccount(c, from, id)) };
    });
  },

  /**
   * Records `bot`, an account there is, as the one the helper bot signs in
   * as (`020_bot_account.sql`). When the record named another account, that
   * one is the bot's from before its key changed: it is deleted as
   * `deleteUser` does, in the same transaction, and returned with what the
   * broker has to be told. Null when there is nothing to do: a first record,
   * the same account, or an earlier one that is gone or moved to `bot`.
   *
   * An earlier account with a handle that is not a reserved one is not a
   * bot's (a bot has its reserved handle, or none yet): it is left, so a
   * BOT_ID set by mistake to somebody's id never costs them their account.
   */
  async recordBot(bot: string): Promise<EarlierBot | null> {
    return tx(async (c) => {
      const first = await c.query(`INSERT INTO bot_account (id) VALUES ($1) ON CONFLICT (single) DO NOTHING`, [bot]);
      if (first.rowCount) return null;
      const known = await c.query<{ id: string }>(`SELECT id FROM bot_account FOR UPDATE`);
      const id = known.rows[0]?.id;
      if (!id || id === bot) return null;
      await c.query(`UPDATE bot_account SET id = $1`, [bot]);
      const account = await c.query<{ username: string | null }>(
        `SELECT username::text AS username FROM users WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const earlier = account.rows[0];
      if (!earlier) return null;
      if (earlier.username && !RESERVED_USERNAMES.has(earlier.username.toLowerCase())) return { id, retired: false };
      const friends = await c.query<{ id: string; convo_id: string; handshake_id: string }>(
        `SELECT CASE WHEN id_lo = $1 THEN id_hi ELSE id_lo END AS id, convo_id, handshake_id
           FROM friendships WHERE id_lo = $1 OR id_hi = $1`,
        [id],
      );
      return { id, retired: true, friends: friends.rows, groups: await deleteAccountRows(c, id) };
    });
  },

  /**
   * Whether an operator banned this id, or, given its key, the v2 id the
   * same key had: a ban from before protocol v3 follows the key.
   */
  async isBanned(id: string, publicKey?: string): Promise<boolean> {
    const row = publicKey
      ? await one(`SELECT 1 FROM banned_ids WHERE id = $1 OR id = encode(pk_digest($2), 'hex')`, [
          id,
          publicKey.toLowerCase(),
        ])
      : await one(`SELECT 1 FROM banned_ids WHERE id = $1`, [id]);
    return row !== null;
  },

  /**
   * The id an account goes by now: `id` itself, or the v3 id of the account
   * that moved away from v2 id `id`. Null when neither exists.
   */
  async currentId(id: string): Promise<string | null> {
    const row = await one<{ id: string }>(`SELECT id FROM users WHERE id = $1 OR legacy_id = $1 LIMIT 1`, [id]);
    return row?.id ?? null;
  },

  /** The v2 id an account had before it moved to protocol v3, or null. */
  async legacyId(id: string): Promise<string | null> {
    const row = await one<{ legacy_id: string | null }>(`SELECT legacy_id FROM users WHERE id = $1`, [id]);
    return row?.legacy_id ?? null;
  },

  /**
   * Bans an id: records it, so its key cannot sign in again, and deletes the
   * account as `deleteUser` does, in one transaction.
   */
  async banUser(id: string): Promise<GroupEffects> {
    return tx(async (c) => {
      // The username goes with the ban, for the admin dashboard's list: the
      // account row that holds it is deleted next.
      await c.query(
        `INSERT INTO banned_ids (id, username)
         VALUES ($1, (SELECT username FROM users WHERE id = $1))
         ON CONFLICT DO NOTHING`,
        [id],
      );
      return deleteAccountRows(c, id);
    });
  },

  /** Lifts a ban, so the key may sign in again, as a new account. Returns whether there was one. */
  async unbanUser(id: string): Promise<boolean> {
    const res = await q(`DELETE FROM banned_ids WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  },

  /** Whether this account's client follows the lanes (migration 019). */
  async followsLanes(id: string): Promise<boolean> {
    const row = await one<{ follows_lanes: boolean }>(`SELECT follows_lanes FROM users WHERE id = $1`, [id]);
    return row?.follows_lanes === true;
  },

  /**
   * Sets whether this account's client follows the lanes. Returns its
   * friends when that changed (their rows may say something else now), null
   * when it already stood so.
   */
  async setFollowsLanes(id: string, follows: boolean): Promise<string[] | null> {
    const changed = await q(`UPDATE users SET follows_lanes = $2 WHERE id = $1 AND follows_lanes <> $2`, [id, follows]);
    if (!changed.rowCount) return null;
    const friends = await q<{ id: string }>(
      `SELECT CASE WHEN id_lo = $1 THEN id_hi ELSE id_lo END AS id FROM friendships WHERE id_lo = $1 OR id_hi = $1`,
      [id],
    );
    return friends.rows.map((r) => r.id);
  },

  async getUsername(id: string): Promise<string | null> {
    const row = await one<{ username: string | null }>(`SELECT username FROM users WHERE id = $1`, [id]);
    return row?.username ?? null;
  },

  /**
   * The identity record a v3 id names, or null for an unknown or v2 id.
   * Clients check it against the id themselves.
   */
  async identityRecord(id: string): Promise<IdentityRecord | null> {
    const row = await one<{ identity_pk: string; prekey_root: string | null; epoch: string | null }>(
      `SELECT identity_pk, prekey_root, epoch::text FROM users WHERE id = $1`,
      [id],
    );
    if (!row?.prekey_root || row.epoch === null) return null;
    return { publicKey: row.identity_pk, prekeyRoot: row.prekey_root, epoch: Number(row.epoch) };
  },

  /** Case-insensitive username lookup. */
  async getIdByUsername(username: string): Promise<string | null> {
    const row = await one<{ id: string }>(`SELECT id FROM users WHERE username = $1`, [username]);
    return row?.id ?? null;
  },

  /** Whether `id` holds a username: what the friend graph asks of an account first. */
  async hasUsername(id: string): Promise<boolean> {
    return (await one(`SELECT 1 FROM users WHERE id = $1 AND username IS NOT NULL`, [id])) !== null;
  },

  /** Resolves an identifier that is either a client id or a username. */
  async resolveToId(identifier: string): Promise<string | null> {
    if (!identifier) return null;
    const lowered = identifier.toLowerCase();
    if (isPeerId(lowered)) return lowered;
    return users.getIdByUsername(identifier);
  },

  /**
   * Claims a username for `id`. Reserved names are claimable only by
   * `reservedOwner` (the deployment's bot). Throws `USERNAME_TAKEN`,
   * `USERNAME_RESERVED`, `INVALID_USERNAME` or `UNKNOWN_IDENTITY`. Resolves
   * with whether the name changed: false when `id` already held it.
   */
  async setUsername(id: string, username: string, reservedOwner: string | null = null): Promise<boolean> {
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(username)) throw new Error("INVALID_USERNAME");
    if (RESERVED_USERNAMES.has(username.toLowerCase()) && id !== reservedOwner) throw new Error("USERNAME_RESERVED");
    const owner = await users.getIdByUsername(username);
    if (owner === id) return false;
    if (owner) throw new Error("USERNAME_TAKEN");
    let res: Awaited<ReturnType<typeof q>>;
    try {
      res = await q(`UPDATE users SET username = $2 WHERE id = $1`, [id, username]);
    } catch (e) {
      // Two claims racing past the owner check: the unique index decides.
      if ((e as { code?: string }).code === "23505") throw new Error("USERNAME_TAKEN");
      throw e;
    }
    if (!res.rowCount) throw new Error("UNKNOWN_IDENTITY");
    return true;
  },

  /**
   * Everyone whose lists show `id`'s username: its friends, both ends of its
   * pending invites, and the members of the groups it is in or invited to.
   * They are the ones to nudge when the name changes.
   */
  async shownTo(id: string): Promise<string[]> {
    const { rows } = await q<{ id: string }>(
      `SELECT CASE WHEN id_lo = $1 THEN id_hi ELSE id_lo END AS id
         FROM friendships WHERE id_lo = $1 OR id_hi = $1
       UNION SELECT to_id FROM invites WHERE from_id = $1
       UNION SELECT from_id FROM invites WHERE to_id = $1
       UNION SELECT m.user_id FROM group_members m
              WHERE m.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1
                                   UNION SELECT group_id FROM group_invites WHERE to_id = $1)`,
      [id],
    );
    return rows.map((r) => r.id).filter((other) => other !== id);
  },

  /**
   * Deletes an account and everything stored about it, except reports filed
   * against it and blocks other users placed on it. Returns what leaving
   * its groups leaves to do at the broker.
   */
  async deleteUser(id: string): Promise<GroupEffects> {
    return tx((c) => deleteAccountRows(c, id));
  },
};
