/**
 * The helper bot: an ordinary HQChat account on the Rust core (the same Engine
 * the apps link, through services/common/src/core-client.ts), so it uses nothing a
 * third-party client could not. It accepts every invite, greets each new
 * friend once and answers messages: commands locally (replies.ts), anything
 * else with Claude Haiku (assistant.ts) for those who sent `/ai on`, when the
 * deployment gives the bot a key.
 *
 *   BASE_URL        the server's origin                (http://127.0.0.1:8090)
 *   MQTT_URL        the broker's WebSocket endpoint     (ws://127.0.0.1:8083/mqtt)
 *   BOT_USERNAME    handle to claim                     (helper)
 *   BOT_SEED        32-byte hex identity seed; generated into BOT_STATE_DIR when unset
 *   BOT_STATE_DIR   where the seed and state persist    (./.bot)
 *   SUPPORT_EMAIL   address given by /support
 *   ANTHROPIC_API_KEY_PATH  file holding the Anthropic key; unset, AI replies are off
 *   BOT_AI_DAILY_LIMIT      AI replies a day, everyone together (2000)
 *
 * The identity still derives from the seed, so the bot keeps its id across
 * the move to the core. The server befriends every new account to the
 * identity named by BOT_ID; `bot --print-id` prints that id for the
 * configured seed and exits.
 *
 * State in BOT_STATE_DIR: `seed` (when BOT_SEED is unset; in production the
 * seed is a credential and is not here), `core/` (the engine's sealed blobs,
 * under a device key derived from the seed), `greeted.json`,
 * `ai-optin.json` (ids that sent `/ai on`), `quota.json` (today's AI reply
 * counts), and `state.json.imported`, the TS client's state
 * the core imported on its first start, kept as a backup. What people say to
 * the AI is kept in memory only, never in BOT_STATE_DIR.
 */

import "@hqchat/common/file-env";
import * as crypto from "node:crypto";
import * as path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { CoreClient } from "@hqchat/common/core-client";
import { startHealthMonitor } from "@hqchat/common/health-monitor";
import { logger } from "@hqchat/common/logger";
import { initObservability } from "@hqchat/common/observability";
import { idOfSeed, loadSeed, openBot } from "@hqchat/common/seeded-client";
import { type Assistant, MODEL, openAssistant } from "./assistant";
import { IdSet } from "./ids";
import { Quota } from "./quota";
import {
  AI_ABOUT,
  AI_BUSY,
  AI_FAILED,
  AI_FORGOT,
  AI_LIMIT,
  AI_NUDGE,
  AI_OFF,
  AI_ON,
  AI_TOO_LONG,
  AI_UNAVAILABLE,
  command,
  reply,
} from "./replies";

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8090").replace(/\/$/, "");
const MQTT_URL = process.env.MQTT_URL || "ws://127.0.0.1:8083/mqtt";
const USERNAME = process.env.BOT_USERNAME || "helper";
const STATE_DIR = process.env.BOT_STATE_DIR || path.join(process.cwd(), ".bot");
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "support@example.com";
/**
 * How often the bot looks for welcomes to send again. A failed one goes at
 * the next look, then after twice as long each time, up to RESEND_MAX_MS:
 * each try claims the friend's prekeys, and the server allows the bot
 * PREKEY_CLAIMS_PER_HOUR claims. An account that never published any, at a
 * steady 15 s, would use them all up within the hour and stop every other
 * welcome.
 */
const GREET_RETRY_MS = 15_000;
/**
 * A welcome the broker took but the friend has not confirmed goes again after
 * this, then after twice as long each time, up to RESEND_MAX_MS: the broker
 * takes a frame for a conversation topic the new account's app has not
 * subscribed to yet, and drops it. The friend keeps one copy of the same
 * message and confirms each.
 */
export const RESEND_FIRST_MS = 20_000;
const RESEND_MAX_MS = 60 * 60_000;
/** A welcome failed or unconfirmed this long is let go: the account never came online. */
export const RESEND_GIVE_UP_MS = 2 * 24 * 60 * 60_000;
/**
 * How long a new friend's welcome waits: a time drawn for each friend from
 * `minMs..=maxMs`. The server befriends the bot at sign-up, so a welcome sent
 * at once puts a key exchange on the wire seconds after an account's first
 * connect, the same burst at the same moment for every new account: someone
 * watching the network learns the app from it, and that the account is new.
 */
export interface WelcomeDelay {
  minMs: number;
  maxMs: number;
  /** A whole number from `min..=max`; the OS generator when absent. */
  draw?: (min: number, max: number) => number;
}

/** No wait: what a bot is given unless it is told otherwise. */
const NO_WELCOME_DELAY: WelcomeDelay = { minMs: 0, maxMs: 0 };

const WELCOME_MIN_MS = 2 * 60_000;
const WELCOME_MAX_MS = 10 * 60_000;

/**
 * The window from BOT_WELCOME_MIN_S and BOT_WELCOME_MAX_S (seconds, zero for
 * no wait), or 2 to 10 minutes when either is absent, is not a whole number
 * of seconds, or the window ends before it starts.
 */
export function welcomeDelayFrom(env: Record<string, string | undefined>): { minMs: number; maxMs: number } {
  const seconds = (raw: string | undefined): number | undefined => {
    const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  };
  const min = seconds(env.BOT_WELCOME_MIN_S);
  const max = seconds(env.BOT_WELCOME_MAX_S);
  if (min === undefined || max === undefined || max < min) return { minMs: WELCOME_MIN_MS, maxMs: WELCOME_MAX_MS };
  return { minMs: min * 1000, maxMs: max * 1000 };
}

/** The window this deployment's bot uses. */
export const WELCOME_DELAY: WelcomeDelay = {
  ...welcomeDelayFrom(process.env),
  draw: (min, max) => (max > min ? crypto.randomInt(min, max + 1) : min),
};
const AI_DAILY_LIMIT = positive(process.env.BOT_AI_DAILY_LIMIT) ?? 2000;
/** Longer messages are refused, not cut: a cut question gets a wrong answer. */
export const AI_MAX_INPUT = 4000;
/** Exchanges remembered per friend, in memory only. */
const AI_MEMORY_TURNS = 10;

const WELCOME = (name: string, ai: boolean) =>
  [
    `welcome to hqchat, @${name}.`,
    "",
    "i'm helper — the account you start with, so your first conversation isn't an empty screen. this chat is end-to-end encrypted like every other one: the server relays it and can't read it.",
    ...(ai
      ? [
          "",
          "i can also answer with AI (Claude, by Anthropic), but only if you send /ai on — /ai says what that shares first. your other chats are never part of it.",
        ]
      : []),
    "",
    "try /help for what i can do, or just say hello.",
  ].join("\n");

function positive(value: string | undefined): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** The ids already welcomed, persisted so a restart never greets twice. */
export class Greeted extends IdSet {}

/** What AI replies need; absent when the deployment gives the bot no key. */
export interface BotAi {
  assistant: Assistant;
  /** Who sent `/ai on`. */
  optIn: IdSet;
  quota: Quota;
}

/** The bot's behaviour on top of a started client. */
export class Bot {
  /** Welcomes in flight, by message id: a friend counts as greeted once the broker has it. */
  private readonly greeting = new Map<string, string>();
  /** Welcomes the core marked failed, by message id, waiting to be sent again. */
  private readonly failed = new Set<string>();
  /** When each welcome that has failed may go again: kept across its tries. */
  private readonly backoff = new Map<string, { since: number; wait: number; next: number }>();
  /**
   * Statuses the core reported while a welcome was being sent: `send` hands
   * out a message's effects before it returns the message's id, so a welcome
   * that fails at once would otherwise never count as failed, stay in flight
   * and never go again.
   */
  private readonly early = new Map<string, string>();
  /** Welcomes the broker took, by message id, until the friend confirms one. */
  private readonly unconfirmed = new Map<string, { since: number; wait: number; next: number }>();
  /** When each friend not yet welcomed may be: drawn once, the first time the friend is seen. */
  private readonly welcomeAt = new Map<string, number>();
  private sending = false;
  private claimed = false;
  /** The conversation with the AI, per friend: memory only, never written to disk. */
  private readonly memory = new Map<string, Anthropic.MessageParam[]>();
  /** Bumped by /forget and /ai off, so an answer in flight is not remembered after them. */
  private readonly forgets = new Map<string, number>();
  /** Friends with an AI call in flight: one at a time each. */
  private readonly asking = new Set<string>();

  constructor(
    private readonly client: CoreClient,
    private readonly greeted: Greeted,
    private readonly username = USERNAME,
    retryMs = GREET_RETRY_MS,
    private readonly ai?: BotAi,
    private readonly now: () => number = Date.now,
    private readonly welcome: WelcomeDelay = NO_WELCOME_DELAY,
  ) {
    setInterval(() => this.retryGreetings(), retryMs).unref();
    client.onMessage((m) => {
      this.welcomeNow(m.peer);
      this.answer(m.peer, m.text);
    });
    client.onEffect((e) => {
      if (e.kind === "invitesChanged") this.acceptInvites();
      else if (e.kind === "friendsChanged") this.greetFriends();
      else if (e.kind === "messageStatus") this.settleGreeting(e.msgId!, e.state!);
      else if (e.kind === "connection" && e.state === "connected") this.claimUsername();
      else if (e.kind === "resetRequested" && e.peer) this.acceptReset(e.peer);
    });
  }

  /**
   * A friend reset the secure session with the bot (their chat stopped
   * delivering). The core asks only once the friend proved its identity key;
   * the bot holds no conversation worth refusing it for, so it accepts.
   */
  private acceptReset(peer: string): void {
    this.client.run(() => this.client.engine.acceptReset(peer, Date.now()));
  }

  private answer(peer: string, text: string): void {
    const local = this.localAnswer(peer, text);
    if (local !== null) this.say(peer, local);
    else if (this.ai) void this.askAi(this.ai, peer, text);
  }

  /** The answer that needs no AI call, or null when the AI answers. */
  private localAnswer(peer: string, text: string): string | null {
    const deps = { supportEmail: SUPPORT_EMAIL };
    const lower = text.trim().toLowerCase();
    const { ai } = this;
    if (lower === "/ai" || lower.startsWith("/ai ")) {
      if (!ai) return AI_UNAVAILABLE;
      const arg = lower.slice("/ai".length).trim();
      if (arg === "on") {
        ai.optIn.add(peer);
        return AI_ON;
      }
      if (arg === "off") {
        ai.optIn.delete(peer);
        this.forget(peer);
        return AI_OFF;
      }
      const state = ai.optIn.has(peer)
        ? `they're on for you, with ${ai.quota.left(peer, Date.now())} left today.`
        : "they're off for you.";
      return `${AI_ABOUT}\n\n${state}`;
    }
    if (lower === "/forget") {
      this.forget(peer);
      return AI_FORGOT;
    }
    const cmd = command(text, deps);
    if (cmd !== null) return cmd;
    if (!ai) return reply(text, deps);
    if (!ai.optIn.has(peer)) return lower.includes("hello") ? reply(text, deps) : AI_NUDGE;
    return null;
  }

  private forget(peer: string): void {
    this.memory.delete(peer);
    this.forgets.set(peer, (this.forgets.get(peer) ?? 0) + 1);
  }

  /** Checks run before any call: one in flight, the length, then the quota (which counts the call). */
  private async askAi(ai: BotAi, peer: string, text: string): Promise<void> {
    if (this.asking.has(peer)) return this.say(peer, AI_BUSY);
    if (text.length > AI_MAX_INPUT) return this.say(peer, AI_TOO_LONG);
    const refused = ai.quota.take(peer, Date.now());
    if (refused) return this.say(peer, AI_LIMIT[refused]);
    this.asking.add(peer);
    try {
      const history = this.memory.get(peer) ?? [];
      const epoch = this.forgets.get(peer);
      const answer = await ai.assistant.answer(history, text);
      // Turned off while the call ran: the reply is dropped with the rest.
      if (!ai.optIn.has(peer)) return;
      if (!answer.ok) return this.say(peer, AI_FAILED);
      if (this.forgets.get(peer) === epoch) {
        const turns: Anthropic.MessageParam[] = [
          ...history,
          { role: "user", content: text },
          { role: "assistant", content: answer.text },
        ];
        this.memory.set(peer, turns.slice(-2 * AI_MEMORY_TURNS));
      }
      this.say(peer, answer.text);
    } finally {
      this.asking.delete(peer);
    }
  }

  private say(peer: string, text: string): void {
    try {
      this.client.send(peer, text);
    } catch (e) {
      logger.warn(`[bot] could not reply to ${peer.slice(0, 12)}…: ${(e as Error).message}`);
    }
  }

  private claimUsername(): void {
    if (this.claimed) return;
    this.claimed = true;
    this.client.run(() => this.client.engine.setUsername(this.username));
  }

  acceptInvites(): void {
    for (const invite of this.client.engine.invites()) {
      this.client.run(() => this.client.engine.accept(invite.id));
    }
  }

  /**
   * The friend wrote first: their welcome goes now. Waiting hides nothing
   * once the person has started the exchange themself.
   */
  private welcomeNow(peer: string): void {
    if (this.greeted.has(peer)) return;
    this.welcomeAt.set(peer, this.now());
    this.greetFriends();
  }

  /** Whether `friend`'s welcome may go at `now`; draws its time the first time it is asked. */
  private welcomeDue(friend: string, now: number): boolean {
    let at = this.welcomeAt.get(friend);
    if (at === undefined) {
      const { minMs, maxMs, draw } = this.welcome;
      at = now + (draw ? draw(minMs, maxMs) : minMs);
      this.welcomeAt.set(friend, at);
    }
    return now >= at;
  }

  /** Welcomes each friend not yet welcomed whose time has come. */
  greetFriends(): void {
    const pending = new Set(this.greeting.values());
    const now = this.now();
    for (const friend of this.client.engine.friends()) {
      if (this.greeted.has(friend.id) || pending.has(friend.id)) continue;
      if (!this.welcomeDue(friend.id, now)) continue;
      this.sending = true;
      try {
        const msgId = this.client.send(friend.id, WELCOME(friend.username || "there", !!this.ai));
        this.greeting.set(msgId, friend.id);
        logger.info(`[bot] welcome ${msgId.slice(0, 8)} to ${friend.id.slice(0, 12)}…`);
        const state = this.early.get(msgId);
        if (state) this.settleGreeting(msgId, state);
      } catch (e) {
        // Not in flight: the next retryGreetings sends a new one.
        logger.warn(`[bot] could not greet ${friend.id.slice(0, 12)}…: ${(e as Error).message}`);
      } finally {
        this.sending = false;
        this.early.clear();
      }
    }
  }

  /**
   * The server befriends a new account before its app publishes prekeys, so
   * the first welcome usually fails: the same message goes again until the
   * broker takes it, and then, less and less often, until the friend confirms
   * it. A friend whose welcome could not even be written gets a new one.
   */
  retryGreetings(): void {
    const now = this.now();
    for (const msgId of this.failed) {
      const b = this.backoff.get(msgId);
      if (b && now < b.next) continue;
      if (b && now - b.since >= RESEND_GIVE_UP_MS) {
        this.settle(msgId);
        continue;
      }
      this.failed.delete(msgId);
      if (b) {
        b.next = now + b.wait;
        b.wait = Math.min(b.wait * 2, RESEND_MAX_MS);
      }
      this.client.run(() => this.client.engine.retry(msgId, now));
    }
    for (const [msgId, u] of this.unconfirmed) {
      if (now < u.next) continue;
      if (now - u.since >= RESEND_GIVE_UP_MS) {
        this.settle(msgId);
        continue;
      }
      u.wait = Math.min(u.wait * 2, RESEND_MAX_MS);
      u.next = now + u.wait;
      logger.info(`[bot] welcome ${msgId.slice(0, 8)} not confirmed yet: sent again`);
      this.client.run(() => this.client.engine.retry(msgId, now));
    }
    this.greetFriends();
  }

  /**
   * The friend's receipt counts; a failed welcome waits for retryGreetings,
   * and one the broker took is sent again by it until the receipt comes.
   */
  private settleGreeting(msgId: string, state: string): void {
    const id = this.greeting.get(msgId);
    if (!id) {
      if (this.sending) this.early.set(msgId, state);
      return;
    }
    if (state !== "sending") logger.info(`[bot] welcome ${msgId.slice(0, 8)} ${state}`);
    if (state === "failed") {
      this.failed.add(msgId);
      if (!this.backoff.has(msgId)) {
        const now = this.now();
        this.backoff.set(msgId, { since: now, wait: GREET_RETRY_MS * 2, next: now });
      }
    } else if (state === "delivered") {
      this.settle(msgId);
    } else if ((state === "sent" || state === "queued") && !this.unconfirmed.has(msgId)) {
      const now = this.now();
      this.unconfirmed.set(msgId, { since: now, wait: RESEND_FIRST_MS, next: now + RESEND_FIRST_MS });
    }
  }

  /** Done with a welcome: its friend counts as greeted. */
  private settle(msgId: string): void {
    const id = this.greeting.get(msgId);
    this.greeting.delete(msgId);
    this.failed.delete(msgId);
    this.unconfirmed.delete(msgId);
    this.backoff.delete(msgId);
    if (id) this.greeted.add(id);
  }
}

function main(): void {
  initObservability("bot");
  startHealthMonitor();
  const seed = loadSeed(STATE_DIR);
  logger.startup(`[bot] id ${idOfSeed(seed)} (set BOT_ID to this on the server)`);
  const client = openBot(STATE_DIR, seed, {
    serverUrl: BASE_URL,
    wssUrl: MQTT_URL,
    // The broker's WebSocket is the bot's private path; hqn/1 is for the internet.
    hqn: false,
    log: (line) => logger.debug(`[bot] ${line}`),
  });
  const assistant = openAssistant();
  const ai = assistant && {
    assistant,
    optIn: new IdSet(path.join(STATE_DIR, "ai-optin.json")),
    quota: new Quota(path.join(STATE_DIR, "quota.json"), { perMinute: 10, perDay: 50, globalPerDay: AI_DAILY_LIMIT }),
  };
  logger.startup(
    ai ? `[bot] AI replies on for those who opt in (${MODEL}, ${AI_DAILY_LIMIT} a day)` : "[bot] AI replies off",
  );
  logger.startup(
    `[bot] a new friend is welcomed after ${WELCOME_DELAY.minMs / 1000} to ${WELCOME_DELAY.maxMs / 1000} s, or when they write`,
  );
  new Bot(
    client,
    new Greeted(path.join(STATE_DIR, "greeted.json")),
    USERNAME,
    GREET_RETRY_MS,
    ai,
    Date.now,
    WELCOME_DELAY,
  );
  client.onEffect((e) => {
    if (e.kind === "connection") logger.debug(`[bot] ${e.state}`);
    if (e.kind === "connection" && e.state === "connected")
      logger.startup(`[bot] connected to the broker at ${MQTT_URL}`);
  });
  client.start();
}

if (require.main === module) {
  if (process.argv.includes("--print-id")) console.log(idOfSeed(loadSeed(STATE_DIR)));
  else main();
}
