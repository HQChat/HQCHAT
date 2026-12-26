/**
 * The dashboard's Sims page: what the sim node (src/sim, docs/runbooks/sim.md)
 * measured, hour by hour, read from sim_reports. The rows hold counts and
 * milliseconds of the synthetic accounts' own traffic, so nothing on this page
 * names or describes a real account.
 *
 * The rows are written by another role on another host: every key and number
 * is read as untrusted, and anything of another shape is left out.
 */

import type { AdminSimReport } from "../server/db/api";
import { type Breach, judge, OBJECTIVES } from "../sim/slo";
import type { Metrics, Percentiles } from "../sim/stats";
import { type Html, html, layout, type Page, time, when } from "./views";

/** How many past hours the page lists. */
export const HISTORY_HOURS = 24;
const HOUR_MS = 3_600_000;
/** How long after the hour a report may still be on its way before it counts as missing. */
const GRACE_MS = 5 * 60_000;
/** The page reloads this often; the node reports once an hour. */
const REFRESH_SECONDS = 300;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** A row's `metrics` in the shape the sim writes; whatever does not fit is dropped. */
export function readMetrics(raw: unknown): Metrics {
  const m = record(raw);
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(record(m.counts))) {
    const n = num(v);
    if (n !== null) counts[k] = n;
  }
  const ms: Record<string, Percentiles> = {};
  for (const [k, v] of Object.entries(record(m.ms))) {
    const p = record(v);
    const n = num(p.n);
    const p50 = num(p.p50);
    const p95 = num(p.p95);
    const p99 = num(p.p99);
    const max = num(p.max);
    if (n !== null && p50 !== null && p95 !== null && p99 !== null && max !== null) ms[k] = { n, p50, p95, p99, max };
  }
  return { windowMs: num(m.windowMs) ?? 0, counts, ms, uptimePct: num(m.uptimePct) };
}

export interface SimHour {
  hour: Date;
  /** The fleet's row, when the hour has one. */
  all: Metrics | null;
  sims: { name: string; metrics: Metrics }[];
}

/** The rows grouped into their hours, newest hour first, sims by name. */
export function byHour(rows: readonly AdminSimReport[]): SimHour[] {
  const hours = new Map<number, SimHour>();
  for (const r of rows) {
    const at = r.hour.getTime();
    const h = hours.get(at) ?? { hour: r.hour, all: null, sims: [] };
    hours.set(at, h);
    const metrics = readMetrics(r.metrics);
    if (r.sim === "all") h.all = metrics;
    else h.sims.push({ name: r.sim, metrics });
  }
  const out = [...hours.values()].sort((a, b) => b.hour.getTime() - a.hour.getTime());
  for (const h of out) h.sims.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** The start of the newest hour whose report should be in by `now`. */
export function expectedHour(now: Date): Date {
  return new Date(Math.floor((now.getTime() - GRACE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS);
}

export type SimStatus =
  | { kind: "none" }
  | { kind: "silent"; last: Date; missed: number }
  | { kind: "breach"; hour: Date; breaches: Breach[] }
  | { kind: "ok"; hour: Date };

/** Where the fleet stands: no report at all, reports stopped, objectives missed, or fine. */
export function status(hours: readonly SimHour[], now: Date): SimStatus {
  const latest = hours.find((h) => h.all !== null);
  if (!latest?.all) return { kind: "none" };
  const missed = Math.round((expectedHour(now).getTime() - latest.hour.getTime()) / HOUR_MS);
  if (missed > 0) return { kind: "silent", last: latest.hour, missed };
  const { breaches } = judge(latest.all);
  return breaches.length ? { kind: "breach", hour: latest.hour, breaches } : { kind: "ok", hour: latest.hour };
}

/** `850 ms`, `2.4 s`, `3.1 min`. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

const percent = (n: number) => `${Math.round(n * 100) / 100}%`;

const TRANSPORT: Record<string, string> = { hqn: "hqn/1", wss: "WebSocket" };
const KIND: Record<string, string> = {
  ping: "a ping",
  echoSim: "an echo to a sim",
  echoReal: "an echo to a real user",
};
const AFTER: Record<string, string> = { start: "starting", drop: "a lost connection", away: "time away" };
const WHO: Record<string, string> = { sims: "sims", real: "real users" };

const named = (table: Record<string, string>, key: string | undefined) =>
  key !== undefined && Object.hasOwn(table, key) ? (table[key] ?? key) : (key ?? "");
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What a latency bucket times, in words; the key itself when it is not one the sim is known to write. */
export function bucketLabel(key: string): string {
  const [a, b, c, ...rest] = key.split(".");
  if (rest.length) return key;
  if (a === "rtt" && b && c) return `Ping until its echo, over ${named(TRANSPORT, b)}, friend ${c}`;
  if (a === "sent" && b && !c) return capital(`${named(KIND, b)}: until marked sent`);
  if (a === "delivered" && b && !c) return capital(`${named(KIND, b)}: until marked delivered`);
  if (a === "connect" && b && !c) return `Connecting after ${named(AFTER, b)}`;
  return key;
}

const COUNTER: Record<string, string> = {
  pingsSent: "Pings sent",
  echoesBack: "Echoes of its own pings received",
  fromSims: "Messages from other sims, echoed",
  fromReal: "Messages from real users, echoed",
  fromBot: "Messages from the helper bot, not echoed",
  echoesCapped: "Echoes held back by the per-peer limit",
  pingsWhileAway: "Pings skipped while away",
  pingsNoFriend: "Pings skipped for lack of a friend",
  realUsers: "Real users who wrote to a sim (one who wrote to two sims counts twice)",
  invitesWithdrawn: "Invites withdrawn before the sim answered",
  friendsRemoved: "Friendships dropped by a sim",
  connects: "Connections made",
  drops: "Connections lost",
  aways: "Chosen spells away",
  lost: "Pings with no echo after 5 minutes",
  late: "Echoes that took more than 30 seconds",
  lateAfterLost: "Echoes that came after their ping was counted lost",
  corrupted: "Echoes that came back different",
  duplicates: "Echoes received a second time",
  unknownOwn: "Echoes of a ping the sim no longer tracks",
};

/** What a counter counts, in words; the key itself when it is not one the sim is known to write. */
export function counterLabel(key: string): string {
  if (Object.hasOwn(COUNTER, key)) return COUNTER[key] ?? key;
  const [a, b, c, ...rest] = key.split(".");
  if (rest.length) return key;
  if (a === "sent" && b && !c) return `Sent: ${named(KIND, b)}`;
  if (a === "sendRefused" && b && !c) return `Send refused: ${named(KIND, b)}`;
  if (a === "delivery" && b && c) return capital(`${named(KIND, b)} reached "${c}"`);
  if (a === "invitesSent" && b && !c) return `Invites sent to ${named(WHO, b)}`;
  if (a === "invitesFrom" && b && !c) return `Invites received from ${named(WHO, b)}`;
  if (a === "accepted" && b && !c) return `Invites accepted, from ${named(WHO, b)}`;
  if (a === "declined" && b && !c) return `Invites declined, from ${named(WHO, b)}`;
  if (a === "dials" && b && !c) return `Dials over ${named(TRANSPORT, b)}`;
  if (a === "failed" && b && c) return `Request "${b}" refused with HTTP ${c}`;
  return key;
}

const GROUPS: { title: string; keys: string[]; prefixes: string[] }[] = [
  {
    title: "Messages",
    keys: [
      "pingsSent",
      "echoesBack",
      "fromSims",
      "fromReal",
      "fromBot",
      "echoesCapped",
      "pingsWhileAway",
      "pingsNoFriend",
      "realUsers",
    ],
    prefixes: ["sent.", "delivery.", "sendRefused."],
  },
  {
    title: "Friends and invites",
    keys: ["invitesWithdrawn", "friendsRemoved"],
    prefixes: ["invitesSent.", "invitesFrom.", "accepted.", "declined."],
  },
  { title: "Connection", keys: ["connects", "drops", "aways"], prefixes: ["dials."] },
  {
    title: "Problems",
    keys: ["lost", "late", "lateAfterLost", "corrupted", "duplicates", "unknownOwn"],
    prefixes: ["failed."],
  },
];

/** The counters under their headings, in the sim's own order; unknown ones last, under "Other". */
export function grouped(counts: Record<string, number>): { title: string; rows: [string, number][] }[] {
  const left = new Map(Object.entries(counts));
  const out = GROUPS.map((g) => {
    const rows = [...left].filter(([k]) => g.keys.includes(k) || g.prefixes.some((p) => k.startsWith(p)));
    for (const [k] of rows) left.delete(k);
    return { title: g.title, rows };
  });
  out.push({ title: "Other", rows: [...left] });
  return out.filter((g) => g.rows.length);
}

const count = (m: Metrics, key: string) => m.counts[key] ?? 0;
const missing = (m: Metrics) => Math.max(0, count(m, "lost") - count(m, "lateAfterLost"));

/** Missing pings and their share of those sent, marked when the share is over the objective. */
function missingCell(m: Metrics): Html {
  const sent = count(m, "pingsSent");
  const n = missing(m);
  const share = sent > 0 ? (100 * n) / sent : 0;
  const over = share > OBJECTIVES.maxMissingPct;
  return html`<td class="num${over ? " bad" : ""}">${n}${sent > 0 ? ` (${percent(share)})` : ""}</td>`;
}

const p95 = (m: Metrics, bucket: string): string => {
  const p = m.ms[bucket];
  return p ? duration(p.p95) : "–";
};

const uptime = (m: Metrics) => (m.uptimePct === null ? "away" : percent(m.uptimePct));

/** `the hour from 2026-12-23 14:00 UTC`, the hour a report covers. */
const hourLabel = (hour: Date) => `the hour from ${when(hour)}`;
/** `12-23 14:00`, for a table whose heading says UTC. */
const hourShort = (hour: Date) => hour.toISOString().slice(5, 16).replace("T", " ");

function banner(s: SimStatus, now: Date): Html {
  switch (s.kind) {
    case "none":
      return html`<p class="flash warn" role="status">No report in the last ${HISTORY_HOURS} hours. Either the sim node has never run here, or it is down: see the runbook, docs/runbooks/sim.md.</p>`;
    case "silent":
      return html`<p class="flash warn" role="status">The sim node has stopped reporting: ${s.missed} hour(s) missing. Its last report covers ${hourLabel(s.last)}, ${time(s.last, now)}.</p>`;
    case "breach":
      return html`<p class="flash warn" role="status">${s.breaches.length} objective(s) missed in ${hourLabel(s.hour)}.</p>`;
    case "ok":
      return html`<p class="flash ok" role="status">Every objective met in ${hourLabel(s.hour)}.</p>`;
  }
}

function objectives(m: Metrics): Html {
  const { met, breaches } = judge(m);
  return html`<div class="objectives">${met.map((s) => html`<span class="tag ok">${s}</span>`)}${breaches.map(
    (b) => html`<span class="tag bad">${b.slo}</span>`,
  )}</div>${breaches.length ? html`<ul>${breaches.map((b) => html`<li><b>${b.slo}</b>: ${b.detail}</li>`)}</ul>` : ""}`;
}

function figures(m: Metrics): Html {
  const sent = count(m, "pingsSent");
  return html`<table>
<tbody>
<tr><th>Pings sent</th><td class="num">${sent}</td></tr>
<tr><th>Echoes received</th><td class="num">${count(m, "echoesBack")}</td></tr>
<tr><th>Missing (no echo after 5 minutes, and none since)</th>${missingCell(m)}</tr>
<tr><th>Late (echo after more than 30 seconds)</th><td class="num">${count(m, "late")}</td></tr>
<tr><th>Came back different</th><td class="num${count(m, "corrupted") > 0 ? " bad" : ""}">${count(m, "corrupted")}</td></tr>
<tr><th>Connected, leaving out chosen time away</th><td class="num">${uptime(m)}</td></tr>
<tr><th>Round trip to an online friend, 95th percentile, hqn/1</th><td class="num">${p95(m, "rtt.hqn.online")}</td></tr>
<tr><th>Round trip to an online friend, 95th percentile, WebSocket</th><td class="num">${p95(m, "rtt.wss.online")}</td></tr>
</tbody>
</table>`;
}

function latency(m: Metrics): Html {
  const rows = Object.entries(m.ms).map(
    ([key, p]) => html`<tr>
<td>${bucketLabel(key)} <code class="muted">${key}</code></td>
<td class="num">${p.n}</td>
<td class="num">${duration(p.p50)}</td>
<td class="num">${duration(p.p95)}</td>
<td class="num">${duration(p.p99)}</td>
<td class="num">${duration(p.max)}</td>
</tr>`,
  );
  if (!rows.length) return html`<p class="empty">Nothing was timed in this hour.</p>`;
  return html`<table>
<thead><tr><th>What was timed</th><th class="num">Samples</th><th class="num">Median</th><th class="num">95 %</th><th class="num">99 %</th><th class="num">Longest</th></tr></thead>
<tbody>${rows}</tbody>
</table>`;
}

function actions(m: Metrics): Html {
  const groups = grouped(m.counts);
  if (!groups.length) return html`<p class="empty">Nothing was counted in this hour.</p>`;
  return html`${groups.map(
    (g) => html`<h3>${g.title}</h3>
<table>
<tbody>${g.rows.map(
      ([key, n]) =>
        html`<tr><td>${counterLabel(key)} <code class="muted">${key}</code></td><td class="num">${n}</td></tr>`,
    )}</tbody>
</table>`,
  )}`;
}

function transportOf(m: Metrics): string {
  const hqn = count(m, "dials.hqn");
  const wss = count(m, "dials.wss");
  if (hqn === 0 && wss === 0) return "–";
  return hqn >= wss ? "hqn/1" : "WebSocket";
}

function bySim(h: SimHour): Html {
  if (!h.sims.length) return html`<p class="empty">No per-sim rows for this hour.</p>`;
  return html`<table>
<thead><tr><th>Sim</th><th>Dialled over</th><th class="num">Pings</th><th class="num">Missing</th><th class="num">Late</th><th class="num">Round trip, 95 %</th><th class="num">Connected</th></tr></thead>
<tbody>${h.sims.map(({ name, metrics: m }) => {
    const t = transportOf(m);
    const bucket = t === "WebSocket" ? "rtt.wss.online" : "rtt.hqn.online";
    return html`<tr>
<td>${name}</td>
<td>${t}</td>
<td class="num">${count(m, "pingsSent")}</td>
${missingCell(m)}
<td class="num">${count(m, "late")}</td>
<td class="num">${p95(m, bucket)}</td>
<td class="num">${uptime(m)}</td>
</tr>`;
  })}</tbody>
</table>`;
}

function history(hours: readonly SimHour[], now: Date): Html {
  const found = new Map(hours.map((h) => [h.hour.getTime(), h]));
  const newest = expectedHour(now).getTime();
  const rows: Html[] = [];
  for (let i = 0; i < HISTORY_HOURS; i++) {
    const hour = new Date(newest - i * HOUR_MS);
    const m = found.get(hour.getTime())?.all;
    if (!m) {
      rows.push(html`<tr><td class="nowrap">${hourShort(hour)}</td><td colspan="7" class="bad">no report</td></tr>`);
      continue;
    }
    const missed = judge(m).breaches.map((b) => html`<span class="tag bad">${b.slo}</span> `);
    rows.push(html`<tr>
<td class="nowrap">${hourShort(hour)}</td>
<td class="num">${count(m, "pingsSent")}</td>
${missingCell(m)}
<td class="num">${count(m, "late")}</td>
<td class="num">${p95(m, "rtt.hqn.online")}</td>
<td class="num">${p95(m, "rtt.wss.online")}</td>
<td class="num">${uptime(m)}</td>
<td>${missed.length ? missed : html`<span class="muted">none</span>`}</td>
</tr>`);
  }
  return html`<table>
<thead><tr><th>Hour from, UTC</th><th class="num">Pings</th><th class="num">Missing</th><th class="num">Late</th><th class="num">hqn/1, 95 %</th><th class="num">WebSocket, 95 %</th><th class="num">Connected</th><th>Objectives missed</th></tr></thead>
<tbody>${rows}</tbody>
</table>`;
}

export function simPage(p: Page, rows: readonly AdminSimReport[]): Html {
  const hours = byHour(rows);
  const latest = hours.find((h) => h.all !== null);
  const detail = latest?.all
    ? html`<h2>Latest report: ${hourLabel(latest.hour)}</h2>
${objectives(latest.all)}
${figures(latest.all)}
<h2>How long things took</h2>
${latency(latest.all)}
<h2>What the sims did</h2>
${actions(latest.all)}
<h2>Sim by sim</h2>
${bySim(latest)}
<h2>Last ${HISTORY_HOURS} hours</h2>
${history(hours, p.now)}`
    : "";
  return layout(
    p,
    "sim",
    html`<h1>Sims</h1>
<p class="muted">Ten synthetic accounts use the service the way phones do and report once an hour. These are counts and timings of their own traffic: no real account is named or described here. This page reloads every ${REFRESH_SECONDS / 60} minutes.</p>
${banner(status(hours, p.now), p.now)}
${detail}`,
    { refresh: REFRESH_SECONDS },
  );
}
