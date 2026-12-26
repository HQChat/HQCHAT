/**
 * What the wire must not give away, as checks over one recorded run of the
 * two-client scenario (scenario.ts leaves the marks and names the flows these
 * read). Each check names the planned change that turns it green; until that
 * change lands the check is listed in expected-failures.json.
 *
 * These are the checks a loopback can make. What needs a real network path is
 * in `UNSEEN`, and is covered by a device run before a release.
 */

import { bytes, chunks, type Span, sends, spread, step } from "./measure";
import type { Event } from "./recorder";

export interface Verdict {
  pass: boolean;
  /** What the record showed, in a line. */
  seen: string;
}

export interface Check {
  id: string;
  /** What a viewer of the network must not be able to tell. */
  title: string;
  /** The change in the transport plan that makes it pass, as "phase.number name". */
  fixedBy: string;
  run(events: readonly Event[]): Verdict;
}

/** The flows of the scenario's two clients: A on hqn/1, B on the WebSocket fallback. */
export const FLOWS = {
  aApi: "a.api",
  aBroker: "a.broker",
  bApi: "b.api",
  bBroker: "b.broker",
} as const;

const BROKERS = [FLOWS.aBroker, FLOWS.bBroker];
const ANY_API = /\.api$/;

/** A new account's broker traffic stays under this until the scenario moves on: a connect, not a key exchange. */
export const QUIET_START_BYTES = 8_000;
/** What may come back to a sender whose friend is away: the broker's ack. */
export const ACK_BYTES = 64;
/** Sends this far apart are separate beats. */
const BEAT_GAP_MS = 1_000;
/** A sign-up step shorter than this has not waited long enough to call the start quiet. */
export const QUIET_START_MIN_MS = 25_000;
/** An idle step shorter than this could miss a habit that comes once a minute. */
export const IDLE_MIN_MS = 150_000;
/**
 * Below this the gaps between keep-alives read as a clock. A timer gives
 * 0.00 to 0.02. Gaps drawn from 25 to 55 s give 0.5 on average over an idle
 * step, and fall under 0.1 by chance about once in a thousand runs: low
 * enough for a test, far enough from a clock to tell the two apart.
 */
export const BEAT_SPREAD = 0.1;

/** A failure to measure when `span` is shorter than `needMs`: a short quiet time proves nothing. */
function tooShort(span: Span, needMs: number, name: string): Verdict | null {
  const ms = span.to - span.from;
  if (ms >= needMs) return null;
  return {
    pass: false,
    seen: `the ${name} step is too short to tell: ${Math.round(ms / 1000)} s of the ${needMs / 1000} s needed`,
  };
}

function quietStart(events: readonly Event[]): Verdict {
  const span = step(events, "signup");
  const short = tooShort(span, QUIET_START_MIN_MS, "sign-up");
  if (short) return short;
  const down = BROKERS.map((flow) => bytes(events, span, { flow, dir: "down" }));
  return {
    pass: down.every((n) => n < QUIET_START_BYTES),
    seen: `${down.join(" and ")} bytes came down the two broker connections before the first invite`,
  };
}

function idleApiQuiet(events: readonly Event[]): Verdict {
  const span = step(events, "idle");
  const short = tooShort(span, IDLE_MIN_MS, "idle");
  if (short) return short;
  const n = bytes(events, span, { flow: ANY_API });
  const requests = sends(chunks(events, span, { flow: ANY_API, dir: "up" }), BEAT_GAP_MS).length;
  return {
    pass: n === 0,
    seen:
      n === 0 ? "nothing on the API connections while idle" : `${n} bytes in ${requests} sends to the API while idle`,
  };
}

function idleBeat(events: readonly Event[]): Verdict {
  const span = step(events, "idle");
  const readings = BROKERS.map((flow) => {
    const times = sends(chunks(events, span, { flow, dir: "up" }), BEAT_GAP_MS).map((s) => s.t);
    return { flow, beats: times.length, spread: spread(times) };
  });
  const unread = readings.find((r) => r.spread === null);
  if (unread) {
    return {
      pass: false,
      seen: `too few keep-alives on ${unread.flow} to tell (${unread.beats}): the idle step is too short`,
    };
  }
  return {
    pass: readings.every((r) => r.spread! >= BEAT_SPREAD),
    seen: readings.map((r) => `${r.flow}: ${r.beats} keep-alives, gaps stray by ${r.spread!.toFixed(2)}`).join("; "),
  };
}

function noMirror(events: readonly Event[]): Verdict {
  const span: Span = step(events, "absent");
  const up = bytes(events, span, { flow: FLOWS.aBroker, dir: "up" });
  const down = bytes(events, span, { flow: FLOWS.aBroker, dir: "down" });
  if (up === 0) return { pass: false, seen: "the sender put nothing on the wire in the absent step" };
  return {
    pass: down <= ACK_BYTES,
    seen: `the sender sent ${up} bytes and ${down} came back while its friend was away`,
  };
}

function fallbackSealed(events: readonly Event[]): Verdict {
  const seen = events.filter((e) => e.kind === "seen" && e.flow === FLOWS.bBroker);
  const carried = bytes(events, { from: 0, to: Number.POSITIVE_INFINITY }, { flow: FLOWS.bBroker });
  if (seen.length === 0 && carried === 0) return { pass: false, seen: "the fallback connection carried nothing" };
  return {
    pass: seen.length === 0,
    seen:
      seen.length === 0
        ? "no topic name readable on the fallback connection"
        : "topic names readable on the fallback connection, behind the TLS that ends at the CDN",
  };
}

export const CHECKS: Check[] = [
  {
    id: "quiet-start",
    title: "a new account does not show a key exchange right after its first connect",
    fixedBy: "1.4 bot-welcome-delay",
    run: quietStart,
  },
  {
    id: "idle-api-quiet",
    title: "an idle client sends nothing to the API",
    fixedBy: "1.1 no-poll",
    run: idleApiQuiet,
  },
  {
    id: "idle-beat",
    title: "keep-alives do not come at a fixed beat",
    fixedBy: "1.2 keepalive-jitter",
    run: idleBeat,
  },
  {
    id: "no-mirror",
    title: "a sender's own message does not come back to it",
    fixedBy: "1.3 split-cv",
    run: noMirror,
  },
  {
    id: "fallback-sealed",
    title: "the WebSocket fallback shows no topic names to whoever ends its TLS",
    fixedBy: "1.7 wss-noise",
    run: fallbackSealed,
  },
];

/** What this harness cannot see on a loopback, and what covers it instead. */
export const UNSEEN: { title: string; why: string }[] = [
  { title: "no name lookup in clear", why: "a loopback has no resolver; device capture" },
  { title: "no account id in any server name", why: "no media host on the local stack; device capture" },
  { title: "ECH present on HTTPS", why: "no TLS on the local stack; device capture, per platform" },
];

/** The topic names of the broker layout, as they read in a PUBLISH that is not sealed. */
export const TOPIC_MARKER = /(?:cv|hs|gm)\/[0-9a-f]{32}|u\/[^/\s]{8,}\/(?:inbox|graph|presence)/;

export interface Judgement {
  /** False when the run must be looked at: a new failure, or a known one that now passes. */
  ok: boolean;
  line: string;
}

/**
 * Weighs a verdict against the list of known failures. A check that fails and
 * is not listed is a regression; one that passes while listed must come off
 * the list, so the list only ever shrinks.
 */
export function judge(check: Check, verdict: Verdict, known: Record<string, string>): Judgement {
  const listed = Object.hasOwn(known, check.id);
  if (verdict.pass && listed) {
    return { ok: false, line: `${check.id} now passes: remove it from expected-failures.json (${verdict.seen})` };
  }
  if (verdict.pass) return { ok: true, line: `${check.id} passes: ${verdict.seen}` };
  if (listed) return { ok: true, line: `${check.id} fails as expected until ${check.fixedBy}: ${verdict.seen}` };
  return { ok: false, line: `${check.id} fails: ${verdict.seen}` };
}
