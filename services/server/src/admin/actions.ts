/**
 * What the admin dashboard does to accounts and reports. Removing an account
 * here does what `POST /account/delete` does when its owner asks: the rows go
 * in one transaction, then the broker drops the live session, takes the former
 * friends and group members off the retired topics and nudges them to refetch.
 */

import { logger } from "@hqchat/common/logger";
import { DB } from "../server/db/api";
import { EMQX } from "../server/emqx";

/** What the operator may record on a report; mirrors the CHECK on reports.disposition. */
export const DISPOSITIONS = ["no-action", "warned", "ejected", "banned"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export function isDisposition(s: string): s is Disposition {
  return (DISPOSITIONS as readonly string[]).includes(s);
}

/** The broker side of an action; injectable for tests. Every call is best effort. */
export interface Enforcement {
  /** Disconnects a client; false when the broker could not be told. */
  kick(id: string): Promise<boolean>;
  revokeFriendshipTopics(id: string, friendId: string, topics: { convoId: string; handshakeId: string }): Promise<void>;
  revokeMailboxes(retired: ReadonlyArray<{ userId: string; mailboxId: string }>): Promise<void>;
  notifyGraphChanged(ids: string[]): Promise<void>;
}

export const liveEnforcement: Enforcement = {
  kick: (id) => EMQX.kick(id),
  revokeFriendshipTopics: (id, friendId, topics) => EMQX.revokeFriendshipTopics(id, friendId, topics),
  revokeMailboxes: (retired) => EMQX.revokeMailboxes(retired),
  notifyGraphChanged: (ids) => EMQX.notifyGraphChanged(ids),
};

export interface Removal {
  /** The username the account had, if any. */
  username: string | null;
  /** Whether the broker confirmed the disconnect. */
  disconnected: boolean;
}

/**
 * Deletes an account, and with `ban` also refuses its key from now on.
 * A ban works on an id whose account is already gone (a report against a
 * deleted account); a plain delete of a missing account is a no-op.
 */
export async function removeAccount(id: string, opts: { ban: boolean }, enforce: Enforcement): Promise<Removal> {
  const username = await DB.getUsername(id);
  const friends = await DB.getFriendsList(id);
  const groups = opts.ban ? await DB.banUser(id) : await DB.deleteUser(id);
  logger.info(`[admin] account ${opts.ban ? "banned" : "deleted"}`);
  const disconnected = await enforce.kick(id);
  await Promise.all(
    friends.map((f) => enforce.revokeFriendshipTopics(id, f.id, { convoId: f.convo_id, handshakeId: f.handshake_id })),
  );
  await enforce.revokeMailboxes(groups.retired);
  await enforce.notifyGraphChanged([...new Set([...friends.map((f) => f.id), ...groups.notify])]);
  return { username, disconnected };
}

export type Resolution =
  | { ok: true; reportedId: string; disconnected: boolean | null }
  | { ok: false; reason: "unknown-disposition" | "not-open" };

/**
 * Records a decision on an open report and enforces it: `ejected` disconnects
 * the reported account, `banned` removes it with a ban. Refuses to overwrite a
 * decision somebody already made.
 */
export async function resolveReport(reportId: string, disposition: string, enforce: Enforcement): Promise<Resolution> {
  if (!isDisposition(disposition)) return { ok: false, reason: "unknown-disposition" };
  const reportedId = await DB.resolveReport(reportId, disposition);
  if (!reportedId) return { ok: false, reason: "not-open" };
  logger.info(`[admin] report ${reportId} → ${disposition}`);
  if (disposition === "banned") {
    const { disconnected } = await removeAccount(reportedId, { ban: true }, enforce);
    return { ok: true, reportedId, disconnected };
  }
  if (disposition === "ejected") return { ok: true, reportedId, disconnected: await enforce.kick(reportedId) };
  return { ok: true, reportedId, disconnected: null };
}
