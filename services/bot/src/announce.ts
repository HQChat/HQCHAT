/**
 * Announcements: free text an operator sends to every friend of the bot, which
 * is every account. The operator talks to the bot like anyone else, from an
 * account listed in BOT_OPERATORS, and nothing goes out without a preview and
 * a confirmation:
 *
 *   /announce <text>     drafts it, and answers with the text and how many get it
 *   /announce send       sends the draft, a few a second
 *   /announce cancel     drops the draft
 *   /announce            says what is drafted
 *
 * Anyone else sending these gets the bot's usual answer, as for any unknown
 * command. The text keeps the operator's case and line breaks. Who already has
 * an announcement is kept per text (`announced-<digest>.json`, ids only), so
 * sending the same text again after a restart reaches only those it missed.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import type { CoreClient } from "@hqchat/common/core-client";
import { logger } from "@hqchat/common/logger";
import { IdSet } from "./ids";

/** Longer drafts are refused: an announcement is read on a phone. */
export const ANNOUNCE_MAX = 2000;
/** Spacing between sends, so the broker's per-client rate is never reached. */
const SEND_GAP_MS = 200;

const PEER_ID = /^[0-9a-f]{64}$/;

/** The operator ids in BOT_OPERATORS (comma or space separated); malformed entries are dropped with a warning. */
export function operatorsOf(value: string | undefined): Set<string> {
  const ids = new Set<string>();
  for (const raw of (value ?? "").split(/[\s,]+/)) {
    const id = raw.trim().toLowerCase();
    if (!id) continue;
    if (PEER_ID.test(id)) ids.add(id);
    else logger.warn(`[bot] BOT_OPERATORS: "${id.slice(0, 12)}…" is not a peer id; ignored`);
  }
  return ids;
}

export class Announcer {
  /** Each operator's draft, in memory only. */
  private readonly drafts = new Map<string, string>();
  /** Announcement messages in flight, by message id, for the bot's retry. */
  private readonly inFlight = new Set<string>();
  private sending = false;

  constructor(
    private readonly client: CoreClient,
    private readonly operators: Set<string>,
    private readonly stateDir: string,
    private readonly say: (peer: string, text: string) => void,
    private readonly gapMs = SEND_GAP_MS,
  ) {}

  /** Whether `msgId` is an announcement, so a failed one is retried like a welcome. */
  owns(msgId: string): boolean {
    return this.inFlight.has(msgId);
  }

  /** Settles an announcement the broker took. */
  settle(msgId: string): void {
    this.inFlight.delete(msgId);
  }

  /** The answer to an operator's /announce, or null when this is not one. */
  handle(peer: string, text: string): string | null {
    if (!this.operators.has(peer)) return null;
    const trimmed = text.trim();
    const match = /^\/announce(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (!match) return null;
    const arg = (match[1] ?? "").trim();
    const draft = this.drafts.get(peer);
    switch (arg.toLowerCase()) {
      case "":
        return draft
          ? `drafted, to ${this.recipients(peer).length} people:\n\n${draft}\n\n/announce send to send it, /announce cancel to drop it.`
          : "nothing drafted. /announce <text> drafts an announcement to everyone.";
      case "cancel":
        this.drafts.delete(peer);
        return draft ? "draft dropped." : "nothing was drafted.";
      case "send":
        if (!draft) return "nothing drafted. /announce <text> first.";
        if (this.sending) return "an announcement is still going out; try again when it is done.";
        this.drafts.delete(peer);
        void this.send(peer, draft);
        return `sending to ${this.recipients(peer).length} people. i'll tell you when it's done.`;
    }
    if (arg.length > ANNOUNCE_MAX) return `that's ${arg.length} characters; the most is ${ANNOUNCE_MAX}.`;
    this.drafts.set(peer, arg);
    return `drafted, to ${this.recipients(peer).length} people:\n\n${arg}\n\n/announce send to send it, /announce cancel to drop it.`;
  }

  /** Every friend who can still read: not the operator, and not blocked or vanished. */
  private recipients(operator: string): string[] {
    return this.client.engine
      .friends()
      .filter((f) => f.id !== operator && !f.blockedAt && !f.vanishedAt)
      .map((f) => f.id);
  }

  private async send(operator: string, text: string): Promise<void> {
    this.sending = true;
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const done = new IdSet(path.join(this.stateDir, `announced-${digest}.json`));
    let sent = 0;
    let skipped = 0;
    let failed = 0;
    try {
      for (const id of this.recipients(operator)) {
        if (done.has(id)) {
          skipped++;
          continue;
        }
        try {
          this.inFlight.add(this.client.send(id, text));
          done.add(id);
          sent++;
        } catch (e) {
          failed++;
          logger.warn(`[bot] announcement to ${id.slice(0, 12)}… not sent: ${(e as Error).message}`);
        }
        await new Promise((r) => setTimeout(r, this.gapMs));
      }
    } finally {
      this.sending = false;
    }
    logger.info(`[bot] announcement ${digest} sent to ${sent}, ${skipped} already had it, ${failed} failed`);
    const parts = [`sent to ${sent} people.`];
    if (skipped) parts.push(`${skipped} already had it.`);
    if (failed) parts.push(`${failed} could not be sent; /announce send again reaches only them.`);
    if (failed) this.drafts.set(operator, text);
    this.say(operator, parts.join(" "));
  }
}
