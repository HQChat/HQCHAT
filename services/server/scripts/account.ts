// Everything this server holds for one account.
//
//   hqcat-ops account <username|id> [--json]        (on the app host)
//
// For answering a lawful request from an authority, or an account holder who
// asks for a copy of their data. The answer to either ends with "nothing else
// is held for this account", so every table that names an account is read
// here: a table added to the schema belongs in `collect` the same day.
//
// It reads and never writes. What it leaves out on purpose:
//
//   * what a reporter typed or handed in. A report is listed (when, which
//     category, what was decided); its text is somebody's words about somebody
//     else and is read through `hqcat-ops reports`.
//   * the token hash of a session and the bytes of a key: they identify nobody
//     and open nothing an authority may ask for.
//   * network addresses. The database has none; see docs/runbooks/account-export.md.

import "../src/common/config";
import { isPeerId } from "@hqchat/common/core";
import { disconnect, q } from "../src/server/db/pg";

/** What the server never has, said in every export so the reader need not infer it. */
export const NOT_HELD = [
  "the content of messages and files: they are end-to-end encrypted and the server has no key",
  "private keys: they never leave the device",
  "an email address, a phone number or a legal name: none is asked for",
  "network addresses: the database records none, only a short digest of the caller's address while a sign-in is in progress",
] as const;

/** Every table `collect` reads. With `TABLES_WITHOUT_ACCOUNT_ROWS` it is the whole schema. */
export const TABLES_READ = [
  "users",
  "banned_ids",
  "push_tokens",
  "sessions",
  "mqtt_session_keys",
  "auth_challenges",
  "rate_counters",
  "active_today",
  "friendships",
  "ended_friendships",
  "invites",
  "blocks",
  "groups",
  "group_members",
  "ended_group_members",
  "group_invites",
  "media_uploads",
  "reports",
  "prekeys_medium",
  "prekeys_onetime",
] as const;

/** Tables no row of which belongs to an account, and why. */
export const TABLES_WITHOUT_ACCOUNT_ROWS: Record<string, string> = {
  app_downloads: "store download counts per day",
  bot_account: "which account the operator's helper bot signs in as",
  mqtt_nonces: "random connection nonces, kept for seconds",
  schema_migrations: "which migrations ran",
  sim_reports: "the sim node's hourly measurements",
  supporters: "a display name typed at checkout, linked to no account",
  usage_daily: "how many accounts were active per day, not which",
};

interface Other {
  id: string;
  username: string | null;
  at: string;
}

interface ReportLine {
  id: string;
  category: string;
  place: string;
  createdAt: string;
  expiresAt: string;
  disposition: string | null;
}

export interface AccountExport {
  generatedAt: string;
  /** The account row, or null when only a ban is left of it. */
  account: {
    id: string;
    username: string | null;
    publicKey: string;
    prekeyRoot: string | null;
    epoch: string | null;
    legacyId: string | null;
    createdAt: string;
  } | null;
  ban: { id: string; username: string | null; bannedAt: string } | null;
  /** Banned accounts that had this account's username before it. */
  formerHolders: Array<{ id: string; bannedAt: string }>;
  devices: Array<{ platform: string; environment: string; token: string; updatedAt: string }>;
  sessions: Array<{ issuedAt: string; expiresAt: string }>;
  brokerKeys: Array<{ createdAt: string; expiresAt: string }>;
  /** Sign-ins in progress. `source` is a short digest of the caller's address, kept for minutes. */
  signInChallenges: Array<{ createdAt: string; expiresAt: string; source: string }>;
  /** Rate-limit counters whose key names this account; each ends with its window. */
  rateCounters: Array<{ key: string; count: number; windowEndsAt: string }>;
  activeToday: boolean;
  contacts: Other[];
  endedContacts: Array<{ id: string; endedAt: string; expiresAt: string }>;
  invitations: { sent: Other[]; received: Other[] };
  blocks: { made: Other[]; received: Other[] };
  groups: Array<{ groupId: string; admin: boolean; joinedAt: string }>;
  formerGroups: Array<{ groupId: string; expiresAt: string }>;
  groupInvitations: { sent: Array<Other & { groupId: string }>; received: Array<Other & { groupId: string }> };
  uploads: Array<{ blobId: string; size: number; createdAt: string; deletedAt: string | null; expiresAt: string }>;
  reports: { filed: ReportLine[]; about: ReportLine[] };
  prekeys: { medium: number; oneTime: number };
  notHeld: readonly string[];
}

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
  return (await q<T>(sql, params)).rows;
}

interface UserRow extends Record<string, unknown> {
  id: string;
  username: string | null;
  identity_pk: string;
  prekey_root: string | null;
  epoch: string | null;
  legacy_id: string | null;
  created_at: Date;
}

interface BanRow extends Record<string, unknown> {
  id: string;
  username: string | null;
  banned_at: Date;
}

/**
 * The account `who` names and the ban that names it, either of which may be
 * missing. A username finds the account that holds it now, else the banned
 * account that held it last.
 */
async function find(who: string): Promise<{ id: string; user: UserRow | null; ban: BanRow | null } | null> {
  const users = `SELECT id, username::text, identity_pk, prekey_root, epoch::text, legacy_id, created_at FROM users`;
  const bans = `SELECT id, username::text, banned_at FROM banned_ids`;
  if (isPeerId(who)) {
    const [user] = await rows<UserRow>(`${users} WHERE id = $1`, [who]);
    const [ban] = await rows<BanRow>(`${bans} WHERE id = $1`, [who]);
    return user || ban ? { id: who, user: user ?? null, ban: ban ?? null } : null;
  }
  const [user] = await rows<UserRow>(`${users} WHERE username = $1`, [who]);
  if (user) {
    const [ban] = await rows<BanRow>(`${bans} WHERE id = $1`, [user.id]);
    return { id: user.id, user, ban: ban ?? null };
  }
  const [ban] = await rows<BanRow>(`${bans} WHERE username = $1 ORDER BY banned_at DESC LIMIT 1`, [who]);
  return ban ? { id: ban.id, user: null, ban } : null;
}

interface OtherRow extends Record<string, unknown> {
  id: string;
  username: string | null;
  at: Date;
}

const other = (r: OtherRow): Other => ({ id: r.id, username: r.username, at: iso(r.at) });

/** The other account of each row of `table` where `mine` is this account, with its username. */
function others(table: string, mine: string, theirs: string, id: string): Promise<OtherRow[]> {
  return rows<OtherRow>(
    `SELECT t.${theirs} AS id, u.username::text AS username, t.created_at AS at
       FROM ${table} t LEFT JOIN users u ON u.id = t.${theirs}
      WHERE t.${mine} = $1 ORDER BY t.created_at`,
    [id],
  );
}

interface ReportRow extends Record<string, unknown> {
  id: string;
  category: string;
  conversation_id: string | null;
  group_id: string | null;
  created_at: Date;
  expires_at: Date;
  disposition: string | null;
}

async function reportLines(column: "reporter_id" | "reported_id", id: string): Promise<ReportLine[]> {
  const found = await rows<ReportRow>(
    `SELECT id::text, category, conversation_id, group_id, created_at, expires_at, disposition
       FROM reports WHERE ${column} = $1 AND expires_at > now() ORDER BY created_at`,
    [id],
  );
  return found.map((r) => ({
    id: r.id,
    category: r.category,
    place: r.group_id ? `group ${r.group_id}` : `conversation ${r.conversation_id}`,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    disposition: r.disposition,
  }));
}

/** Everything held for the account `who` names (a username or an id), or null when nothing names it. */
export async function collect(who: string): Promise<AccountExport | null> {
  const found = await find(who);
  if (!found) return null;
  const { id, user, ban } = found;

  const formerHolders = user?.username
    ? await rows<BanRow>(
        `SELECT id, username::text, banned_at FROM banned_ids WHERE username = $1 AND id <> $2 ORDER BY banned_at`,
        [user.username, id],
      )
    : [];
  const devices = await rows<{ platform: string; environment: string; token: string; updated_at: Date }>(
    `SELECT platform, environment, token, updated_at FROM push_tokens WHERE id = $1 ORDER BY updated_at`,
    [id],
  );
  const sessions = await rows<{ iat: Date; expires_at: Date }>(
    `SELECT iat, expires_at FROM sessions WHERE id = $1 ORDER BY iat`,
    [id],
  );
  const brokerKeys = await rows<{ created_at: Date; expires_at: Date }>(
    `SELECT created_at, expires_at FROM mqtt_session_keys WHERE id = $1 ORDER BY created_at`,
    [id],
  );
  const challenges = await rows<{ created_at: Date; expires_at: Date; source: string }>(
    `SELECT created_at, expires_at, source FROM auth_challenges WHERE id = $1 AND expires_at > now() ORDER BY created_at`,
    [id],
  );
  const counters = await rows<{ key: string; n: number; window_ends_at: Date }>(
    `SELECT key, n, window_ends_at FROM rate_counters
      WHERE position($1 in key) > 0 AND window_ends_at > now() ORDER BY key`,
    [id],
  );
  const active = await rows(`SELECT 1 FROM active_today WHERE id = $1 AND day = (now() AT TIME ZONE 'UTC')::date`, [
    id,
  ]);
  const contacts = await rows<OtherRow>(
    `SELECT u.id, u.username::text AS username, f.created_at AS at
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.id_lo = $1 THEN f.id_hi ELSE f.id_lo END
      WHERE f.id_lo = $1 OR f.id_hi = $1 ORDER BY f.created_at`,
    [id],
  );
  const ended = await rows<{ id: string; ended_at: Date; expires_at: Date }>(
    `SELECT CASE WHEN id_lo = $1 THEN id_hi ELSE id_lo END AS id, ended_at, expires_at
       FROM ended_friendships WHERE (id_lo = $1 OR id_hi = $1) AND expires_at > now() ORDER BY ended_at`,
    [id],
  );
  const memberships = await rows<{ group_id: string; admin: boolean; joined_at: Date }>(
    `SELECT m.group_id, COALESCE(g.admin_id = m.user_id, false) AS admin, m.joined_at
       FROM group_members m JOIN groups g ON g.id = m.group_id
      WHERE m.user_id = $1 ORDER BY m.joined_at`,
    [id],
  );
  const formerGroups = await rows<{ group_id: string; expires_at: Date }>(
    `SELECT group_id, expires_at FROM ended_group_members WHERE user_id = $1 AND expires_at > now() ORDER BY expires_at`,
    [id],
  );
  const groupInvites = (mine: string, theirs: string) =>
    rows<OtherRow & { group_id: string }>(
      `SELECT t.group_id, t.${theirs} AS id, u.username::text AS username, t.created_at AS at
         FROM group_invites t LEFT JOIN users u ON u.id = t.${theirs}
        WHERE t.${mine} = $1 ORDER BY t.created_at`,
      [id],
    );
  const uploads = await rows<{
    blob_id: string;
    size: string;
    created_at: Date;
    deleted_at: Date | null;
    expires_at: Date;
  }>(
    `SELECT blob_id, size::text, created_at, deleted_at, expires_at
       FROM media_uploads WHERE uploader_id = $1 ORDER BY created_at`,
    [id],
  );
  const [counts] = await rows<{ medium: string; one_time: string }>(
    `SELECT (SELECT count(*) FROM prekeys_medium WHERE id = $1)::text AS medium,
            (SELECT count(*) FROM prekeys_onetime WHERE id = $1)::text AS one_time`,
    [id],
  );
  const withGroup = (r: OtherRow & { group_id: string }) => ({ ...other(r), groupId: r.group_id });

  return {
    generatedAt: new Date().toISOString(),
    account: user && {
      id: user.id,
      username: user.username,
      publicKey: user.identity_pk,
      prekeyRoot: user.prekey_root,
      epoch: user.epoch,
      legacyId: user.legacy_id,
      createdAt: iso(user.created_at),
    },
    ban: ban && { id: ban.id, username: ban.username, bannedAt: iso(ban.banned_at) },
    formerHolders: formerHolders.map((b) => ({ id: b.id, bannedAt: iso(b.banned_at) })),
    devices: devices.map((d) => ({
      platform: d.platform,
      environment: d.environment,
      token: d.token,
      updatedAt: iso(d.updated_at),
    })),
    sessions: sessions.map((s) => ({ issuedAt: iso(s.iat), expiresAt: iso(s.expires_at) })),
    brokerKeys: brokerKeys.map((k) => ({ createdAt: iso(k.created_at), expiresAt: iso(k.expires_at) })),
    signInChallenges: challenges.map((c) => ({
      createdAt: iso(c.created_at),
      expiresAt: iso(c.expires_at),
      source: c.source,
    })),
    rateCounters: counters.map((c) => ({ key: c.key, count: c.n, windowEndsAt: iso(c.window_ends_at) })),
    activeToday: active.length > 0,
    contacts: contacts.map(other),
    endedContacts: ended.map((e) => ({ id: e.id, endedAt: iso(e.ended_at), expiresAt: iso(e.expires_at) })),
    invitations: {
      sent: (await others("invites", "from_id", "to_id", id)).map(other),
      received: (await others("invites", "to_id", "from_id", id)).map(other),
    },
    blocks: {
      made: (await others("blocks", "blocker_id", "blocked_id", id)).map(other),
      received: (await others("blocks", "blocked_id", "blocker_id", id)).map(other),
    },
    groups: memberships.map((m) => ({ groupId: m.group_id, admin: m.admin, joinedAt: iso(m.joined_at) })),
    formerGroups: formerGroups.map((g) => ({ groupId: g.group_id, expiresAt: iso(g.expires_at) })),
    groupInvitations: {
      sent: (await groupInvites("from_id", "to_id")).map(withGroup),
      received: (await groupInvites("to_id", "from_id")).map(withGroup),
    },
    uploads: uploads.map((u) => ({
      blobId: u.blob_id,
      size: Number(u.size),
      createdAt: iso(u.created_at),
      deletedAt: isoOrNull(u.deleted_at),
      expiresAt: iso(u.expires_at),
    })),
    reports: { filed: await reportLines("reporter_id", id), about: await reportLines("reported_id", id) },
    prekeys: { medium: Number(counts?.medium ?? 0), oneTime: Number(counts?.one_time ?? 0) },
    notHeld: NOT_HELD,
  };
}

const named = (o: { id: string; username: string | null }) => (o.username ? `${o.username}  ${o.id}` : o.id);

/** One titled block of lines, with "none" for an empty one so absence is stated. */
function section(title: string, lines: string[]): string {
  return [`${title} (${lines.length})`, ...(lines.length ? lines : ["none"]).map((l) => `  ${l}`)].join("\n");
}

/** The export as text an operator can read and attach to an answer. */
export function render(e: AccountExport): string {
  const head = e.account
    ? [
        `username     ${e.account.username ?? "(none)"}`,
        `id           ${e.account.id}`,
        `created      ${e.account.createdAt}`,
        `public key   ${e.account.publicKey}`,
        `prekey root  ${e.account.prekeyRoot ?? "(none)"}`,
        `epoch        ${e.account.epoch ?? "(none)"}`,
        `earlier id   ${e.account.legacyId ?? "(none)"}`,
        `active today ${e.activeToday ? "yes" : "no"}`,
        `prekeys      ${e.prekeys.medium} medium-term, ${e.prekeys.oneTime} one-time`,
      ]
    : ["no account row: the account was deleted or banned, and what follows is all that is left"];
  const ban = e.ban
    ? [`banned ${e.ban.bannedAt}, as ${e.ban.username ?? "(no username)"}, id ${e.ban.id}`]
    : ["not banned"];
  const former = e.formerHolders.map((f) => `${f.id} held this name before, banned ${f.bannedAt}`);
  const reportLine = (r: ReportLine) =>
    `${r.createdAt}  ${r.category}  ${r.place}  ${r.disposition ?? "open"}  until ${r.expiresAt}  ${r.id}`;
  const invite = (i: Other & { groupId: string }) => `${i.at}  group ${i.groupId}  ${named(i)}`;

  return [
    `account export, ${e.generatedAt}`,
    "",
    head.join("\n"),
    "",
    ban.join("\n"),
    ...(former.length ? ["", section("earlier holders of this username", former)] : []),
    "",
    section(
      "devices registered for notifications",
      e.devices.map((d) => `${d.updatedAt}  ${d.platform}  ${d.environment}  ${d.token}`),
    ),
    "",
    section(
      "sign-in sessions",
      e.sessions.map((s) => `issued ${s.issuedAt}  expires ${s.expiresAt}`),
    ),
    "",
    section(
      "broker session keys",
      e.brokerKeys.map((k) => `created ${k.createdAt}  expires ${k.expiresAt}`),
    ),
    "",
    section(
      "sign-ins in progress",
      e.signInChallenges.map((c) => `started ${c.createdAt}  expires ${c.expiresAt}  address digest ${c.source}`),
    ),
    "",
    section(
      "rate-limit counters",
      e.rateCounters.map((c) => `${c.key}  ${c.count}  until ${c.windowEndsAt}`),
    ),
    "",
    section(
      "contacts",
      e.contacts.map((c) => `${c.at}  ${named(c)}`),
    ),
    "",
    section(
      "ended contacts",
      e.endedContacts.map((c) => `ended ${c.endedAt}  kept until ${c.expiresAt}  ${c.id}`),
    ),
    "",
    section(
      "invitations sent",
      e.invitations.sent.map((i) => `${i.at}  ${named(i)}`),
    ),
    "",
    section(
      "invitations received",
      e.invitations.received.map((i) => `${i.at}  ${named(i)}`),
    ),
    "",
    section(
      "blocked by this account",
      e.blocks.made.map((b) => `${b.at}  ${named(b)}`),
    ),
    "",
    section(
      "accounts that blocked it",
      e.blocks.received.map((b) => `${b.at}  ${named(b)}`),
    ),
    "",
    section(
      "groups",
      e.groups.map((g) => `joined ${g.joinedAt}  ${g.admin ? "admin " : "member"}  ${g.groupId}`),
    ),
    "",
    section(
      "groups left or removed from",
      e.formerGroups.map((g) => `kept until ${g.expiresAt}  ${g.groupId}`),
    ),
    "",
    section("group invitations sent", e.groupInvitations.sent.map(invite)),
    "",
    section("group invitations received", e.groupInvitations.received.map(invite)),
    "",
    section(
      "encrypted files uploaded",
      e.uploads.map(
        (u) =>
          `${u.createdAt}  ${u.size} bytes  ${u.deletedAt ? `deleted ${u.deletedAt}` : `until ${u.expiresAt}`}  ${u.blobId}`,
      ),
    ),
    "",
    section("reports it filed", e.reports.filed.map(reportLine)),
    "",
    section("reports about it", e.reports.about.map(reportLine)),
    "",
    "not held, for any account:",
    ...e.notHeld.map((l) => `  ${l}`),
    "",
    "Nothing else is held for this account.",
  ].join("\n");
}

/** Prints the export for `who` as text or JSON; the exit code says whether there was one. */
export async function report(who: string | undefined, json: boolean): Promise<number> {
  if (!who) {
    console.error("usage: hqcat-ops account <username|id> [--json]");
    return 2;
  }
  const e = await collect(who);
  if (!e) {
    console.error(`no account "${who}": no account row and no ban names it.`);
    return 1;
  }
  console.log(json ? JSON.stringify(e, null, 2) : render(e));
  return 0;
}

// Only when this file is the process entry point. Imported, it prints nothing
// and closes no pool: the caller owns both.
if (require.main === module) {
  const args = process.argv.slice(2);
  report(
    args.find((a) => a !== "--json"),
    args.includes("--json"),
  )
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    })
    .finally(() => disconnect());
}
