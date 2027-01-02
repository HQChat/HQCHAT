import * as crypto from "node:crypto";
import type * as http from "node:http";
import { core, isPeerId } from "@hqchat/common/core";
import { logger } from "@hqchat/common/logger";
import { DONATIONS_ENABLED } from "../common/config";
import {
  type AdminRefusal,
  DB,
  type GroupEffects,
  type PushEnvironment,
  type PushPlatform,
  REPORT_CATEGORIES,
  type ReportCategory,
} from "./db/api";
import { handleDonate, notFoundPage } from "./donate";
import { EMQX } from "./emqx";
import {
  bearer,
  HttpError,
  type JsonBody,
  MAX_BODY_BYTES,
  notFound,
  optionalBase64,
  optionalString,
  readJson,
  requireHex,
  requireString,
  send,
} from "./http";
import { setLanes } from "./lanes";
import { setting } from "./limits";
import { MEDIA, mediaDelete, mediaUpload } from "./media";
import { StripeService, type SupporterEvent, supporterFromEvent } from "./stripe";
import { Turns } from "./turns";

const HQC_PUBLIC_KEY_BYTES = 7237;
const MAX_ONETIME_PER_UPLOAD = 8;
/** Medium-term prekeys per upload: a client keeps four periods published. */
const MAX_MEDIUM_PER_UPLOAD = 4;
/** Periods in a schedule, and the siblings in a path to its root. */
const PREKEY_COUNT = 512;
const PREKEY_PATH_LENGTH = 9;
/** Largest one-time prekey id: the column is a Postgres integer. */
const MAX_PREKEY_ID = 2 ** 31 - 1;
const PREKEY_UPLOADS_PER_DAY = setting("PREKEY_UPLOADS_PER_DAY", 30);
const PREKEY_CLAIMS_PER_HOUR = setting("PREKEY_CLAIMS_PER_HOUR", 120);
/** One-time prekeys one friend may take from another per window; later claims get the medium-term key. */
const ONETIME_CLAIMS_PER_PAIR = 1;
const ONETIME_CLAIM_WINDOW_SECONDS = 10 * 60;
const MAX_PEER_IDENTIFIER = 128;
export const FRIEND_CAP = setting("FRIEND_CAP", 150);
const INVITES_PER_DAY = setting("INVITES_PER_DAY", 20);
/** A new name is told to everyone the account is shown to, so names are not changed by the minute. */
const USERNAME_CHANGES_PER_DAY = setting("USERNAME_CHANGES_PER_DAY", 20);
/** Members of a group, pending invitations included. */
const GROUP_MEMBER_CAP = 32;
/**
 * Groups per user. A client holds one subscription per group beside about
 * three per friend, and the broker allows 512: 150 friends leave room for 50.
 */
export const GROUP_CAP = 50;
const REPORTS_PER_DAY = setting("REPORTS_PER_DAY", 20);
const MAX_REPORT_NOTE = 2000;
const MAX_REPORT_EXCERPT = 4000;
const MAX_REPORT_FRAME_BYTES = 96 * 1024;
const MAX_REPORT_MESSAGE_ID_BYTES = 128;
/** A sealed reported file: 64 MiB at most (a video), plus header, HQC ciphertext, pointer and tag (evidence.rs). */
const MAX_REPORT_EVIDENCE_BYTES = 64 * 1024 * 1024 + 64 * 1024;
/** What a sealed report starts with: "HQCR" and its version. */
const REPORT_EVIDENCE_MAGIC = Buffer.from("HQCR\x01", "latin1");
/** Only /report takes a body this large, and only after its daily limit. */
const MAX_REPORT_BODY_BYTES = Math.ceil(MAX_REPORT_EVIDENCE_BYTES / 3) * 4 + MAX_BODY_BYTES;
/**
 * A report with a file in it is held in memory whole while it is read, at
 * several times its size, and this process has a memory limit: such bodies
 * are read one at a time, one per account, and the next waits its turn.
 */
const reportBodies = new Turns(setting("REPORT_BODIES_AT_ONCE", 1), setting("REPORT_BODY_WAIT_MS", 20_000));
/** Reported files one account may have stored in a day, in bytes: two of the largest. */
const REPORT_EVIDENCE_BYTES_PER_DAY = setting("REPORT_EVIDENCE_BYTES_PER_DAY", 2 * MAX_REPORT_EVIDENCE_BYTES);
/** Reported files stored in all, in bytes. They sit in the database until their report lapses. */
const REPORT_EVIDENCE_BYTES_KEPT = setting("REPORT_EVIDENCE_BYTES_KEPT", 1024 * 1024 * 1024);
const DAY_SECONDS = 24 * 60 * 60;
/** The deployment's helper bot, the only identity allowed a reserved username. */
const BOT_ID = (process.env.BOT_ID || "").toLowerCase() || null;

// Hex keys, the paths of the medium-term ones, and room for the JSON around them.
const MAX_PREKEY_UPLOAD_BYTES =
  (MAX_ONETIME_PER_UPLOAD + MAX_MEDIUM_PER_UPLOAD) * (HQC_PUBLIC_KEY_BYTES * 2 + 64) +
  MAX_MEDIUM_PER_UPLOAD * PREKEY_PATH_LENGTH * 67;
if (MAX_PREKEY_UPLOAD_BYTES > MAX_BODY_BYTES - 4096) {
  throw new Error("a prekey upload can exceed MAX_BODY_BYTES; lower MAX_ONETIME_PER_UPLOAD");
}
if (Math.ceil(MAX_REPORT_FRAME_BYTES / 3) * 4 + MAX_REPORT_NOTE + MAX_REPORT_EXCERPT + 512 > MAX_BODY_BYTES) {
  throw new Error("a report can exceed MAX_BODY_BYTES; lower MAX_REPORT_FRAME_BYTES");
}

type Request = { req: http.IncomingMessage; res: http.ServerResponse; id: string };
type Route = (r: Request) => Promise<void>;

const ok = (res: http.ServerResponse, extra: object = {}) => send(res, 200, { ok: true, ...extra });

async function peerArg(req: http.IncomingMessage, field: string): Promise<string | null> {
  return DB.resolveToId(requireString(await readJson(req), field, { max: MAX_PEER_IDENTIFIER }));
}

/** Counts one use of a daily quota; false once it is spent. */
async function withinDailyLimit(key: string, max: number): Promise<boolean> {
  return (await DB.bumpCounter(key, DAY_SECONDS)) <= max;
}

async function friendCapReached(id: string): Promise<boolean> {
  return (await DB.countFriends(id)) >= FRIEND_CAP;
}

/**
 * A username is required: an account without one makes no friends, so it has
 * no conversation, and every account an operator is asked about has a name.
 * Friendships made before the rule stay; so does the way out (`/username`).
 */
async function requireUsername(id: string): Promise<void> {
  if (!(await DB.hasUsername(id))) throw new HttpError(403, "USERNAME_REQUIRED", "Choose a username first");
}

const groupArg = (body: JsonBody) => requireHex(body, "group", 32).toLowerCase();

/** The roster version an admin's request was made against. */
function versionArg(body: JsonBody): number {
  const version = body.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new HttpError(400, "INVALID_FIELD", "version must be a positive integer");
  }
  return version;
}

/** A member or invitee named by id or username; null when the server knows nobody by it. */
function groupPeerArg(body: JsonBody, field: string): Promise<string | null> {
  return DB.resolveToId(requireString(body, field, { max: MAX_PEER_IDENTIFIER }));
}

type GroupRefusal =
  | AdminRefusal
  | { outcome: "not-friends" | "already-member" | "full" | "limit" | "no-invitation" | "no-member" };

/**
 * Answers a group request that was not carried out. An unknown group and a
 * group the caller is not in are one answer: a non-member learns nothing.
 */
function refuseGroup(res: http.ServerResponse, refusal: GroupRefusal): void {
  const [status, body] = groupRefusal(refusal);
  send(res, status, body);
}

function groupRefusal(refusal: GroupRefusal): [status: number, body: object] {
  switch (refusal.outcome) {
    case "not-found":
      return [404, { error: "NOT_FOUND" }];
    case "not-admin":
      return [403, { error: "NOT_ADMIN" }];
    case "frozen":
      return [409, { error: "GROUP_FROZEN" }];
    case "stale":
      return [409, { error: "STALE_VERSION", version: refusal.version }];
    case "not-friends":
      return [403, { error: "NOT_FRIENDS" }];
    case "already-member":
      return [409, { error: "ALREADY_MEMBER" }];
    case "full":
      return [409, { error: "GROUP_FULL", limit: GROUP_MEMBER_CAP }];
    case "limit":
      return [409, { error: "GROUP_LIMIT", limit: GROUP_CAP }];
    case "no-invitation":
      return [404, { error: "NO_INVITATION" }];
    case "no-member":
      return [404, { error: "NO_SUCH_MEMBER" }];
  }
}

/**
 * Tells the broker about a roster change: the retired mailboxes lose their
 * live subscriptions, then everyone whose /groups answer changed is nudged
 * to read it again.
 */
async function groupChanged(effects: GroupEffects): Promise<void> {
  await EMQX.revokeMailboxes(effects.retired);
  await EMQX.notifyGraphChanged(effects.notify);
}

/** C0 except tab and newline, DEL, C1. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the purpose
const REPORT_TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/**
 * The reporter's own note. Control characters other than tab and newline are
 * refused: the note is printed on the operator's terminal, where an escape
 * sequence could rewrite the queue or the clipboard.
 */
function reportNote(body: Record<string, unknown>): string | null {
  const value = optionalString(body, "note", { max: MAX_REPORT_NOTE });
  if (value !== null && REPORT_TEXT_CONTROL.test(value)) {
    throw new HttpError(400, "INVALID_FIELD", "note must not contain control characters");
  }
  return value;
}

/**
 * The quoted message. Its text is the reported person's, so a control
 * character in it must not make the report fail: each becomes U+FFFD.
 */
function reportExcerpt(body: Record<string, unknown>): string | null {
  const value = optionalString(body, "excerpt", { max: MAX_REPORT_EXCERPT });
  return value === null ? null : value.replace(new RegExp(REPORT_TEXT_CONTROL.source, "g"), "\ufffd");
}

/**
 * A reported file, sealed by the reporter's app to the operator's moderation
 * key. The server cannot open it; it checks only that it is one.
 */
function reportEvidence(body: Record<string, unknown>): Buffer | null {
  const sealed = optionalBase64(body, "evidence", MAX_REPORT_EVIDENCE_BYTES);
  if (sealed && !sealed.subarray(0, REPORT_EVIDENCE_MAGIC.length).equals(REPORT_EVIDENCE_MAGIC)) {
    throw new HttpError(400, "INVALID_FIELD", "evidence must be a sealed media report");
  }
  return sealed;
}

function reportMessageId(body: Record<string, unknown>): string | null {
  const value = optionalString(body, "messageId", { max: MAX_REPORT_MESSAGE_ID_BYTES });
  if (value === null) return null;
  // C1 too: the database's [[:cntrl:]] check refuses it, and a 400 says why.
  const hasControl = [...value].some(
    (c) => c.charCodeAt(0) < 0x20 || (c.charCodeAt(0) >= 0x7f && c.charCodeAt(0) <= 0x9f),
  );
  if (Buffer.byteLength(value, "utf8") > MAX_REPORT_MESSAGE_ID_BYTES || hasControl) {
    throw new HttpError(400, "INVALID_FIELD", "messageId must be at most 128 bytes with no control characters");
  }
  return value;
}

/** The refusals `setUsername` names; any other error is not the client's to read. */
const USERNAME_REFUSALS = new Set(["USERNAME_RESERVED", "INVALID_USERNAME", "UNKNOWN_IDENTITY"]);

/** A file a report hands in by the id of a blob its reporter uploaded. */
interface HandedIn {
  blobId: string;
  size: number;
  sha256: string;
}

/**
 * The blob a report names as its file (`evidenceBlob`), if it names one: a
 * blob this account was given an upload slot for, of a size a reported file
 * can have. The report then carries 64 characters in place of the file.
 */
async function handedIn(body: Record<string, unknown>, id: string): Promise<HandedIn | null> {
  if (body.evidenceBlob === undefined || body.evidenceBlob === null) return null;
  if (body.evidence !== undefined && body.evidence !== null) {
    throw new HttpError(400, "INVALID_FIELD", "a report hands in its file or names it, not both");
  }
  const blobId = requireHex(body, "evidenceBlob", 32).toLowerCase();
  const row = await DB.ownMediaUpload(id, blobId);
  if (!row || row.size > MAX_REPORT_EVIDENCE_BYTES) {
    throw new HttpError(400, "INVALID_FIELD", "evidenceBlob must be a file this account uploaded");
  }
  return { blobId, ...row };
}

/**
 * Reads a handed-in blob from the storage, one at a time as large bodies
 * are: the sealed file, or the answer that says why there is none. What is
 * read must be what the slot was signed for, and a sealed report.
 */
async function fetched(
  file: HandedIn,
  id: string,
): Promise<Buffer | { status: number; error: string; limit?: number }> {
  const config = MEDIA.config;
  if (!config) return { status: 503, error: "MEDIA_DISABLED" };
  const turn = await reportBodies.take(id);
  if (turn === "held") return { status: 429, error: "RATE_LIMITED", limit: 1 };
  if (turn === "busy") return { status: 503, error: "BUSY" };
  try {
    const sealed = await MEDIA.getObject(config.r2, file.blobId, file.size);
    if (sealed === "missing") return { status: 409, error: "FILE_NOT_UPLOADED" };
    if (!sealed) return { status: 502, error: "STORAGE_UNAVAILABLE" };
    const hash = crypto.createHash("sha256").update(sealed).digest("hex");
    if (hash !== file.sha256 || !sealed.subarray(0, REPORT_EVIDENCE_MAGIC.length).equals(REPORT_EVIDENCE_MAGIC)) {
      return { status: 400, error: "INVALID_FIELD" };
    }
    return sealed;
  } finally {
    turn();
  }
}

/**
 * Takes a handed-in blob out of the storage once its report is filed, or
 * refused for what the blob holds: the copy that counts is the report's. One
 * left behind goes with the bucket's own expiry.
 */
async function discard(file: HandedIn): Promise<void> {
  const config = MEDIA.config;
  if (!config) return;
  try {
    if (await MEDIA.deleteObject(config.r2, file.blobId)) await DB.markMediaDeleted(file.blobId);
  } catch (e) {
    logger.warn(`[report] a handed-in blob was not removed: ${e instanceof Error ? e.message : e}`);
  }
}

/** Files the report in `req`, whose body is at most `maxBytes`. */
async function fileReport({ req, res, id }: Request, maxBytes: number): Promise<void> {
  if (!(await withinDailyLimit(`report:day:${id}`, REPORTS_PER_DAY))) {
    return send(res, 429, { error: "RATE_LIMITED", limit: REPORTS_PER_DAY });
  }
  const body = await readJson(req, maxBytes);
  const inGroup = body.group !== undefined && body.group !== null;
  if (inGroup && body.conversation !== undefined && body.conversation !== null) {
    throw new HttpError(400, "INVALID_FIELD", "a report names a conversation or a group, not both");
  }
  const peer = requireString(body, "peer", { max: MAX_PEER_IDENTIFIER }).toLowerCase();
  // Before the place is looked at: a request that could never file a report
  // learns nothing about who is where.
  const category = requireString(body, "category", { max: 32 }).toLowerCase();
  if (!(REPORT_CATEGORIES as readonly string[]).includes(category)) {
    throw new HttpError(400, "INVALID_FIELD", `category must be one of: ${REPORT_CATEGORIES.join(", ")}`);
  }
  let reportedId: string;
  let conversation: string | null = null;
  let group: string | null = null;
  if (inGroup) {
    group = groupArg(body);
    // Whoever left or was taken out still counts for a while, so neither removing
    // someone nor leaving makes abuse unreportable. From outside, a group that
    // exists and one that does not are the same answer.
    const peers = await DB.reportableGroupPeers(group, id);
    if (!peers) return send(res, 404, { error: "NO_GROUP" });
    // Someone who was never in the group and someone who was never in it
    // with the reporter are one answer.
    if (!peers.includes(peer)) {
      return send(res, 400, { error: "PEER_MISMATCH", message: "peer is not another member of that group" });
    }
    reportedId = peer;
  } else {
    conversation = requireHex(body, "conversation", 32).toLowerCase();
    // An ended friendship still counts for a while, so unfriending first does not make abuse unreportable.
    const members = await DB.reportableMembers(conversation);
    if (members.length !== 2) return send(res, 404, { error: "NO_CONVERSATION" });
    if (!members.includes(id)) return send(res, 403, { error: "NOT_A_MEMBER" });
    reportedId = members[0] === id ? members[1]! : members[0]!;
    // A conversation from before the reported account moved to protocol v3
    // is the reporter's read-only contact, which still names the old id.
    if (peer !== reportedId && peer !== (await DB.legacyId(reportedId))) {
      return send(res, 400, { error: "PEER_MISMATCH", message: "peer is not the other member of that conversation" });
    }
  }
  let evidence = reportEvidence(body);
  const named = await handedIn(body, id);
  const bytes = evidence?.length ?? named?.size;
  const room = bytes
    ? await DB.evidenceRoom(id, bytes, REPORT_EVIDENCE_BYTES_PER_DAY, REPORT_EVIDENCE_BYTES_KEPT)
    : "ok";
  if (room !== "ok") evidence = null;
  else if (named) {
    const read = await fetched(named, id);
    if (!Buffer.isBuffer(read)) {
      // What it holds will not change: it goes. Anything else may be sent again.
      if (read.status === 400) await discard(named);
      const { status, ...answer } = read;
      return send(res, status, answer);
    }
    evidence = read;
  }
  const reportId = await DB.createReport({
    reporterId: id,
    reportedId,
    conversationId: conversation,
    groupId: group,
    category: category as ReportCategory,
    note: reportNote(body),
    excerpt: reportExcerpt(body),
    frame: optionalBase64(body, "frame", MAX_REPORT_FRAME_BYTES),
    messageId: reportMessageId(body),
    evidence,
  });
  // The report stands without its file; the operator is told when the
  // store is full, since no report can hand in a file until it is not.
  if (room === "reporter") logger.warn(`[report] file not kept for ${reportId}: its reporter's day is spent`);
  if (room === "store") logger.error(`[report] file not kept for ${reportId}: the store of reported files is full`);
  if (named) await discard(named);
  // Every report is a journal line, which the operator's alert emails on:
  // the report id and category only, never who or what. Sentry gets the
  // first and then a count per window.
  logger.eventBatched("[report] reports filed", `[report] report.created ${reportId} ${category}`);
  ok(res, { id: reportId });
}

/** Routes that need a session, keyed by "METHOD path". */
const authenticated: Record<string, Route> = {
  "POST /username": async ({ req, res, id }) => {
    const username = requireString(await readJson(req), "username", { min: 3, max: 32 });
    // Asking for the name already held changes nothing and costs nothing.
    if (
      username !== (await DB.getUsername(id)) &&
      !(await withinDailyLimit(`username:day:${id}`, USERNAME_CHANGES_PER_DAY))
    ) {
      return send(res, 429, { error: "RATE_LIMITED", limit: USERNAME_CHANGES_PER_DAY });
    }
    let changed: boolean;
    try {
      changed = await DB.setUsername(id, username, BOT_ID && (await DB.currentId(BOT_ID)));
    } catch (e) {
      const code = (e as Error).message;
      if (code === "USERNAME_TAKEN") throw new HttpError(409, code, "That username is taken");
      if (USERNAME_REFUSALS.has(code)) throw new HttpError(400, code, "That username is not allowed");
      throw e; // anything else is a 500 with no detail
    }
    // Clients read the directory when told to, not on a clock: without this
    // the new name would wait for each of them to reconnect.
    const shownTo = changed ? await DB.shownTo(id) : [];
    if (shownTo.length) await EMQX.notifyGraphChanged(shownTo);
    ok(res, { username });
  },

  "GET /friends": async ({ res, id }) => send(res, 200, { friends: await DB.getFriendsList(id) }),

  // The client's word on whether it follows the lanes: yes once the broker
  // confirmed its subscriptions, no when the broker refused it one.
  "POST /lanes": async ({ req, res, id }) =>
    send(res, 200, { lanes: await setLanes(id, (await readJson(req)).follows === true) }),

  "POST /media/upload": ({ req, res, id }) => mediaUpload(req, res, id),

  "GET /friends/invites": async ({ res, id }) => send(res, 200, { invites: await DB.getMyInvites(id) }),

  "POST /friends/invite": async ({ req, res, id }) => {
    await requireUsername(id);
    if (await friendCapReached(id)) return send(res, 409, { error: "FRIEND_LIMIT", limit: FRIEND_CAP });
    if (!(await withinDailyLimit(`invite:day:${id}`, INVITES_PER_DAY))) {
      return send(res, 429, { error: "RATE_LIMITED", limit: INVITES_PER_DAY });
    }
    const to = requireString(await readJson(req), "to", { max: MAX_PEER_IDENTIFIER });
    const target = await DB.resolveToId(to);
    if (target && (await DB.isBlocked(id, target))) return send(res, 404, { error: "NOT_FOUND" });
    let toId: string;
    try {
      toId = await DB.invite(id, to);
    } catch (e) {
      const code = (e as Error).message;
      if (code === "NOT_FOUND") return send(res, 404, { error: code });
      if (code === "SELF_INVITE") throw new HttpError(400, code, "You cannot invite yourself");
      if (code === "ALREADY_FRIENDS") throw new HttpError(409, code, "You are already friends");
      throw e;
    }
    await EMQX.notifyGraphChanged([toId]);
    ok(res);
  },

  "POST /friends/accept": async ({ req, res, id }) => {
    await requireUsername(id);
    if (await friendCapReached(id)) return send(res, 409, { error: "FRIEND_LIMIT", limit: FRIEND_CAP });
    const fromId = await peerArg(req, "from");
    if (!fromId) return send(res, 400, { ok: false });
    if (await DB.isBlocked(id, fromId)) return send(res, 404, { error: "NOT_FOUND" });
    // The cap is enforced again inside the accept, where concurrent accepts cannot race it.
    const outcome = await DB.acceptInvite(fromId, id, FRIEND_CAP);
    if (outcome === "full") return send(res, 409, { error: "FRIEND_LIMIT", limit: FRIEND_CAP });
    if (outcome === "peer-full") return send(res, 409, { error: "FRIEND_LIMIT", limit: FRIEND_CAP, peer: true });
    if (outcome === "no-invite") return send(res, 400, { ok: false });
    await EMQX.notifyGraphChanged([fromId, id]);
    const topics = await DB.getFriendshipTopics(id, fromId);
    ok(res, topics ? { friend: { id: fromId, convo_id: topics.convoId, handshake_id: topics.handshakeId } } : {});
  },

  "POST /friends/cancel": async ({ req, res, id }) => {
    const peer = await peerArg(req, "peer");
    const done = !!peer && ((await DB.cancelInvite(id, peer)) || (await DB.declineInvite(id, peer)));
    if (done && peer) await EMQX.notifyGraphChanged([peer, id]);
    send(res, done ? 200 : 400, { ok: done });
  },

  "POST /friends/remove": async ({ req, res, id }) => {
    const peer = await peerArg(req, "peer");
    const topics = peer ? await DB.removeFriendship(id, peer) : null;
    if (peer && topics) {
      await EMQX.revokeFriendshipTopics(id, peer, topics);
      await EMQX.notifyGraphChanged([peer, id]);
    }
    send(res, topics ? 200 : 400, { ok: !!topics });
  },

  "POST /friends/block": async ({ req, res, id }) => {
    const peer = await peerArg(req, "peer");
    if (!peer) return send(res, 404, { error: "NOT_FOUND" });
    if (peer === id) return send(res, 400, { error: "SELF_BLOCK" });
    await DB.block(id, peer);
    await DB.cancelInvite(id, peer);
    await DB.declineInvite(id, peer);
    const topics = await DB.removeFriendship(id, peer);
    if (topics) await EMQX.revokeFriendshipTopics(id, peer, topics);
    await EMQX.notifyGraphChanged([peer, id]);
    ok(res);
  },

  "POST /friends/unblock": async ({ req, res, id }) => {
    const peer = await peerArg(req, "peer");
    if (!peer) return send(res, 404, { error: "NOT_FOUND" });
    const lifted = await DB.unblock(id, peer);
    if (lifted) await EMQX.notifyGraphChanged([peer, id]);
    send(res, lifted ? 200 : 400, { ok: lifted });
  },

  "GET /friends/blocked": async ({ res, id }) => send(res, 200, { blocked: await DB.blockedIds(id) }),

  "GET /groups": async ({ res, id }) => send(res, 200, await DB.listGroups(id)),

  "POST /groups/create": async ({ res, id }) => {
    const group = await DB.createGroup(id, GROUP_CAP);
    if (group === "limit") return refuseGroup(res, { outcome: "limit" });
    await EMQX.notifyGraphChanged([id]);
    ok(res, { group });
  },

  "POST /groups/invite": async ({ req, res, id }) => {
    await requireUsername(id);
    // The same allowance as friend invites: either is a way to reach someone unasked.
    if (!(await withinDailyLimit(`invite:day:${id}`, INVITES_PER_DAY))) {
      return send(res, 429, { error: "RATE_LIMITED", limit: INVITES_PER_DAY });
    }
    const body = await readJson(req);
    const [group, version, to] = [groupArg(body), versionArg(body), await groupPeerArg(body, "to")];
    const done = await DB.inviteToGroup(id, group, to, version, GROUP_MEMBER_CAP);
    if (done.outcome !== "invited") return refuseGroup(res, done);
    await groupChanged(done);
    ok(res, { version: done.version });
  },

  "POST /groups/accept": async ({ req, res, id }) => {
    await requireUsername(id);
    const done = await DB.acceptGroupInvite(id, groupArg(await readJson(req)), GROUP_CAP);
    if (done.outcome !== "accepted") return refuseGroup(res, done);
    await groupChanged(done);
    // The accepter needs every member's mailbox now, not after a /groups round trip.
    ok(res, { group: done.group });
  },

  "POST /groups/decline": async ({ req, res, id }) => {
    const done = await DB.declineGroupInvite(id, groupArg(await readJson(req)));
    if (done.outcome !== "declined") return refuseGroup(res, done);
    await groupChanged(done);
    ok(res);
  },

  "POST /groups/cancel": async ({ req, res, id }) => {
    const body = await readJson(req);
    const [group, version, to] = [groupArg(body), versionArg(body), await groupPeerArg(body, "to")];
    const done = await DB.cancelGroupInvite(id, group, to, version);
    if (done.outcome !== "cancelled") return refuseGroup(res, done);
    await groupChanged(done);
    ok(res, { version: done.version });
  },

  "POST /groups/remove": async ({ req, res, id }) => {
    const body = await readJson(req);
    const [group, version, member] = [groupArg(body), versionArg(body), await groupPeerArg(body, "member")];
    const done = await DB.removeGroupMember(id, group, member, version);
    if (done.outcome === "self") throw new HttpError(400, "SELF_REMOVE", "Hand the group over, then leave it");
    if (done.outcome !== "removed") return refuseGroup(res, done);
    await groupChanged(done);
    ok(res, { version: done.version });
  },

  "POST /groups/leave": async ({ req, res, id }) => {
    const done = await DB.leaveGroup(id, groupArg(await readJson(req)));
    if (done.outcome !== "left") return refuseGroup(res, done);
    await groupChanged(done);
    ok(res);
  },

  "POST /groups/handover": async ({ req, res, id }) => {
    const body = await readJson(req);
    const [group, version, to] = [groupArg(body), versionArg(body), await groupPeerArg(body, "to")];
    const done = await DB.handOverGroup(id, group, to, version);
    if (done.outcome === "self") throw new HttpError(400, "SELF_HANDOVER", "You are already the admin");
    if (done.outcome !== "handed-over") return refuseGroup(res, done);
    await groupChanged(done);
    ok(res, { version: done.version });
  },

  "POST /report": async (ctx) => {
    // A body that states no length is taken for a large one.
    if (Number(ctx.req.headers["content-length"]) <= MAX_BODY_BYTES) return fileReport(ctx, MAX_BODY_BYTES);
    const turn = await reportBodies.take(ctx.id);
    if (turn === "held") return send(ctx.res, 429, { error: "RATE_LIMITED", limit: 1 });
    if (turn === "busy") return send(ctx.res, 503, { error: "BUSY" });
    try {
      await fileReport(ctx, MAX_REPORT_BODY_BYTES);
    } finally {
      turn();
    }
  },

  "POST /prekeys": async ({ req, res, id }) => {
    if (!(await withinDailyLimit(`prekeys:day:${id}`, PREKEY_UPLOADS_PER_DAY))) {
      return send(res, 429, { error: "RATE_LIMITED", limit: PREKEY_UPLOADS_PER_DAY });
    }
    const body = await readJson(req);
    const record = await DB.identityRecord(id);
    if (!record) return send(res, 403, { error: "NOT_A_V3_IDENTITY" });
    if (body.medium !== undefined && !Array.isArray(body.medium)) {
      throw new HttpError(400, "INVALID_FIELD", "medium must be a list of { index, prekey, path }");
    }
    const rawMedium: unknown[] = Array.isArray(body.medium) ? body.medium : [];
    if (rawMedium.length > MAX_MEDIUM_PER_UPLOAD) {
      throw new HttpError(400, "TOO_MANY_PREKEYS", `at most ${MAX_MEDIUM_PER_UPLOAD} medium-term prekeys per upload`);
    }
    const medium = rawMedium.map((entry, i) => {
      const item = entry as Record<string, unknown>;
      const index = item?.index;
      if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= PREKEY_COUNT) {
        throw new HttpError(400, "INVALID_FIELD", `medium[${i}].index must be an integer in 0..${PREKEY_COUNT - 1}`);
      }
      const prekey = requireHex(item, "prekey", HQC_PUBLIC_KEY_BYTES);
      const path = Array.isArray(item.path) ? item.path : [];
      if (
        path.length !== PREKEY_PATH_LENGTH ||
        !path.every((h): h is string => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
      ) {
        throw new HttpError(400, "INVALID_FIELD", `medium[${i}].path must be ${PREKEY_PATH_LENGTH} hashes`);
      }
      // V2: only a key on the schedule this id commits to is ever served.
      if (!core.prekeyProofMatches(index as number, prekey, path, record.prekeyRoot)) {
        throw new HttpError(400, "INVALID_PREKEY_PROOF", `medium[${i}] is not under this identity's prekey root`);
      }
      return { index: index as number, prekey, path };
    });
    const raw: unknown[] = Array.isArray(body.oneTime) ? body.oneTime : [];
    if (raw.length > MAX_ONETIME_PER_UPLOAD) {
      throw new HttpError(400, "TOO_MANY_PREKEYS", `at most ${MAX_ONETIME_PER_UPLOAD} one-time prekeys per upload`);
    }
    const oneTime = raw.map((entry, i) => {
      const item = entry as Record<string, unknown>;
      if (!Number.isInteger(item?.id) || (item.id as number) < 0 || (item.id as number) > MAX_PREKEY_ID) {
        throw new HttpError(400, "INVALID_FIELD", `oneTime[${i}].id must be an integer in 0..${MAX_PREKEY_ID}`);
      }
      return { id: item.id as number, prekey: requireHex(item, "prekey", HQC_PUBLIC_KEY_BYTES) };
    });
    // The previous period stays for initiators whose clock is a little behind.
    const current = core.prekeyPeriod(record.epoch, Math.floor(Date.now() / 1000)) ?? 0;
    ok(res, { accepted: await DB.putPrekeyBundle(id, medium, oneTime, Math.max(0, current - 1)) });
  },

  "POST /prekeys/claim": async ({ req, res, id }) => {
    if ((await DB.bumpCounter(`prekeys:claim:${id}`, 60 * 60)) > PREKEY_CLAIMS_PER_HOUR) {
      return send(res, 429, { error: "RATE_LIMITED", limit: PREKEY_CLAIMS_PER_HOUR });
    }
    const peer = await peerArg(req, "peer");
    // A session starts from the other side's prekeys, so a claim is allowed to
    // whoever may open one: a friend, or a member of a group the two share.
    // The answer to anyone else keeps the name clients already know.
    if (!peer || !(await DB.canReach(id, peer))) return send(res, 403, { error: "NOT_FRIENDS" });
    // One friend cannot drain another's pool: past the per-pair allowance a
    // claim still gets the medium-term key, and the one-time keys stay for others.
    const record = await DB.identityRecord(peer);
    const period = record && core.prekeyPeriod(record.epoch, Math.floor(Date.now() / 1000));
    if (period === null || period === undefined) return send(res, 404, { error: "NO_PREKEYS" });
    const pairClaims = await DB.bumpCounter(`prekeys:pair:${id}:${peer}`, ONETIME_CLAIM_WINDOW_SECONDS);
    // The server's current period: the initiator checks it is live on its own clock.
    const claimed = await DB.claimPrekey(peer, period, pairClaims <= ONETIME_CLAIMS_PER_PAIR);
    if (!claimed) return send(res, 404, { error: "NO_PREKEYS" });
    send(res, 200, claimed);
  },

  "GET /prekeys/count": async ({ res, id }) =>
    send(res, 200, {
      remaining: await DB.countOneTimePrekeys(id),
      maxId: await DB.maxOneTimePrekeyId(id),
      target: MAX_ONETIME_PER_UPLOAD,
    }),

  "POST /push/token": async ({ req, res, id }) => {
    const body = await readJson(req);
    const platform = requireString(body, "platform", { max: 16 });
    const environment = requireString(body, "environment", { max: 16 });
    if (platform !== "ios" && platform !== "macos" && platform !== "android")
      throw new HttpError(400, "INVALID_FIELD", "platform is ios, macos or android");
    if (environment !== "production" && environment !== "sandbox") {
      throw new HttpError(400, "INVALID_FIELD", "environment is production or sandbox");
    }
    if (platform === "android") {
      // FCM has one environment. Its registration token goes into the JSON body
      // sent to Google and is case-sensitive, so it is kept as registered.
      if (environment !== "production") throw new HttpError(400, "INVALID_FIELD", "android registers in production");
      const token = requireString(body, "token", { min: 100, max: 4096 });
      if (!/^[A-Za-z0-9_:-]+$/.test(token))
        throw new HttpError(400, "INVALID_FIELD", "token must be an FCM registration token");
      await DB.setPushToken(id, "android", "production", token);
      return ok(res);
    }
    // An APNs device token is hex; it is put into the request path sent to Apple.
    const token = requireString(body, "token", { min: 64, max: 200 });
    if (!/^[0-9a-fA-F]+$/.test(token))
      throw new HttpError(400, "INVALID_FIELD", "token must be an APNs device token (hex)");
    await DB.setPushToken(id, platform as PushPlatform, environment as PushEnvironment, token.toLowerCase());
    ok(res);
  },

  "POST /account/delete": async ({ req, res, id }) => {
    const friends = await DB.getFriendsList(id);
    const groups = await DB.deleteUser(id);
    await DB.revokeSessionToken(bearer(req));
    await EMQX.kick(id);
    // Former friends are taken off the retired topics and told to refetch,
    // as for an unfriend: clients read the directory when told to.
    await Promise.all(
      friends.map((f) => EMQX.revokeFriendshipTopics(id, f.id, { convoId: f.convo_id, handshakeId: f.handshake_id })),
    );
    // The groups it was in lose it as a member who left, their mailboxes rotated.
    await EMQX.revokeMailboxes(groups.retired);
    await EMQX.notifyGraphChanged([...new Set([...friends.map((f) => f.id), ...groups.notify])]);
    ok(res);
  },
};

/** Answers the routes that need no session; false when `url` is not one of them. */
async function publicRoute(res: http.ServerResponse, method: string, url: string) {
  if (method !== "GET") return false;
  if (url === "/info") {
    send(res, 200, { name: process.env.SERVER_NAME || "hqchat", version: process.env.SERVER_VERSION || "dev" });
  } else if (url.startsWith("/users")) {
    const username = new URL(url, "http://x").searchParams.get("username") || "";
    send(res, 200, { username, id: username ? await DB.getIdByUsername(username) : null });
  } else {
    const peerKey = url.match(/^\/peer\/([^/?]+)\/key$/);
    if (!peerKey) return false;
    let id: string;
    try {
      id = decodeURIComponent(peerKey[1]!).toLowerCase();
    } catch {
      throw new HttpError(400, "INVALID_FIELD", "id is not a valid URL path segment");
    }
    if (!isPeerId(id))
      throw new HttpError(400, "INVALID_FIELD", `id must be ${core.PEER_ID_LENGTH} lowercase hex characters`);
    // The record the id is the digest of: the client checks it before pinning it.
    const record = await DB.identityRecord(id);
    if (record) send(res, 200, { id, ...record });
    else send(res, 404, { error: "UNKNOWN_PEER" });
  }
  return true;
}

function stripeWebhook(req: http.IncomingMessage, res: http.ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    try {
      const event = StripeService.constructEvent(Buffer.concat(chunks), String(req.headers["stripe-signature"] || ""));
      const name = supporterFromEvent(event as unknown as SupporterEvent);
      if (name) await DB.recordSupporter(name);
      res.writeHead(200).end("ok");
    } catch (e) {
      logger.error(`[stripe-webhook] ${(e as Error).message}`);
      res.writeHead(400).end("webhook error");
    }
  });
}

/** Every route of app-api, as a request listener. */
export function createApiHandler(): http.RequestListener {
  return async (req, res) => {
    const url = req.url || "";
    const method = req.method || "GET";
    try {
      if (DONATIONS_ENABLED && method === "POST" && url === "/stripe/webhook") return stripeWebhook(req, res);
      if (DONATIONS_ENABLED && (url.startsWith("/donate") || url.startsWith("/supporters"))) {
        return void handleDonate(req, res).catch((e: unknown) => {
          logger.error("[donate] handler error", e);
          if (!res.headersSent) res.writeHead(500).end("error");
        });
      }
      if (await publicRoute(res, method, url)) return;
      // The delete token is the capability: a session would tie the receiver to the blob.
      if (method === "POST" && url === "/media/delete") return await mediaDelete(req, res);

      const route = authenticated[`${method} ${url}`];
      if (!route) {
        if (notFoundPage(req, res)) return;
        return notFound(res);
      }
      const session = await DB.resolveSessionToken(bearer(req));
      if (!session) return send(res, 401, { error: "unauthenticated" });
      await route({ req, res, id: session.id });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
      logger.error(`[api] ${method} ${url}: ${(e as Error).message}`, e as Error);
      return send(res, 500, { error: "INTERNAL" });
    }
  };
}
