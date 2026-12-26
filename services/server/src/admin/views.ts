/**
 * The admin dashboard's pages, rendered on the server: plain HTML forms and
 * one stylesheet, no script. Everything a user typed goes through `text`,
 * which escapes HTML and shows control and bidirectional characters as
 * escapes, so a note cannot reorder or hide what the operator reads.
 */

import type { AdminBan, AdminReport, AdminStats, AdminUpload, AdminUser } from "../server/db/api";
import { DISPOSITIONS, type Disposition } from "./actions";

/** A fragment of HTML that is already safe to emit. */
export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Bidirectional overrides and isolates, which can reorder what the operator reads. */
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

const hex = (c: string, width: number) => c.codePointAt(0)?.toString(16).padStart(width, "0") ?? "";

/** User text, made printable and escaped for HTML. Newlines and tabs are kept. */
export function text(s: string | null | undefined): Html {
  const printable = (s ?? "").replace(CONTROL_RE, (c) => `\\x${hex(c, 2)}`).replace(BIDI_RE, (c) => `\\u${hex(c, 4)}`);
  return new Html(printable.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c));
}

/** A template tag: interpolated values are escaped unless they are `Html` (or arrays of it). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    out += render(v) + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

function render(v: unknown): string {
  if (v instanceof Html) return v.value;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === null || v === undefined || v === false) return "";
  return text(String(v)).value;
}

export const short = (id: string) => `${id.slice(0, 12)}…`;

/** `2026-12-16 14:03 UTC`. */
export function when(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** `3 h ago`, from `now`. */
export function ago(d: Date, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

export function time(d: Date, now: Date): Html {
  return html`<time datetime="${d.toISOString()}" title="${when(d)}">${ago(d, now)}</time>`;
}

/** An account by name, linked to its page while it exists. */
function who(id: string | null, username: string | null, opts: { exists: boolean; banned?: boolean }): Html {
  if (!id) return html`<span class="muted">deleted account</span>`;
  const name = username ? html`@${username}` : html`<span class="muted">no username</span>`;
  const tag = opts.banned
    ? html` <span class="tag bad">banned</span>`
    : !opts.exists
      ? html` <span class="tag">deleted</span>`
      : html``;
  const label = html`${name} <code class="muted">${short(id)}</code>`;
  return opts.exists ? html`<a href="/users/${id}">${label}</a>${tag}` : html`${label}${tag}`;
}

export interface Page {
  title: string;
  stats: AdminStats;
  csrf: string;
  now: Date;
  flash?: { kind: "ok" | "warn"; message: string } | undefined;
}

export type Tab = "reports" | "users" | "bans" | "sim";

/** The page frame. `refresh` reloads the page every so many seconds, without script. */
export function layout(p: Page, active: Tab, body: Html, opts: { refresh?: number } = {}): Html {
  const tab = (key: Tab, href: string, label: string, n?: number) =>
    html`<a href="${href}" class="${key === active ? "on" : ""}">${label}${n === undefined ? "" : html` <span class="n">${n}</span>`}</a>`;
  const refresh = opts.refresh ? html`<meta http-equiv="refresh" content="${opts.refresh}">\n` : "";
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
${refresh}<title>${p.title} · hqchat admin</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header>
  <strong>hqchat admin</strong>
  <nav>
    ${tab("reports", "/reports", "Reports", p.stats.openReports)}
    ${tab("users", "/users", "Users", p.stats.users)}
    ${tab("bans", "/bans", "Bans", p.stats.bans)}
    ${tab("sim", "/sim", "Sims")}
  </nav>
</header>
<main>
${p.flash ? html`<p class="flash ${p.flash.kind}" role="status">${p.flash.message}</p>` : ""}
${body}
</main>
</body>
</html>
`;
}

/** A one-button form posting to `action`. */
function button(
  p: Page,
  action: string,
  label: string,
  opts: { cls?: string; fields?: Record<string, string> } = {},
): Html {
  const fields = Object.entries(opts.fields ?? {}).map(
    ([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`,
  );
  return html`<form method="post" action="${action}" class="inline">
<input type="hidden" name="csrf" value="${p.csrf}">${fields}<button class="${opts.cls ?? ""}">${label}</button></form>`;
}

const DISPOSITION_LABEL: Record<Disposition, string> = {
  "no-action": "No action",
  warned: "Warned",
  ejected: "Disconnect",
  banned: "Ban…",
};

const DISPOSITION_HELP: Record<Disposition, string> = {
  "no-action": "close it, nothing done",
  warned: "close it, you warned them yourself",
  ejected: "close it and disconnect their live session",
  banned: "delete the account and refuse its key from now on",
};

function reportCard(p: Page, r: AdminReport, open: boolean): Html {
  const repeat =
    r.againstSubject > 1 ? html`<span class="tag bad">${r.againstSubject} reports against this account</span>` : "";
  const actions = open
    ? html`<div class="actions">${DISPOSITIONS.map((d) =>
        button(p, `/reports/${r.id}/resolve`, DISPOSITION_LABEL[d], {
          cls: d === "banned" ? "danger" : d === "no-action" ? "quiet" : "",
          fields: { disposition: d },
        }),
      )}</div>
<p class="help">${DISPOSITIONS.map((d) => html`<span><b>${DISPOSITION_LABEL[d].replace("…", "")}</b> ${DISPOSITION_HELP[d]}</span>`)}</p>`
    : html`<p class="muted">Handled ${r.handledAt ? time(r.handledAt, p.now) : ""}: <b>${r.disposition ?? "?"}</b></p>`;
  return html`<article class="card">
<div class="row">
  <span class="tag cat-${r.category}">${r.category}</span>
  ${r.inGroup ? html`<span class="tag">in a group</span>` : ""}
  ${repeat}
  <span class="muted right">filed ${time(r.createdAt, p.now)}</span>
</div>
<p><span class="label">Against</span> ${who(r.reportedId, r.reportedUsername, { exists: r.reportedExists, banned: r.reportedBanned })}</p>
<p><span class="label">By</span> ${who(r.reporterId, r.reporterUsername, { exists: r.reporterId !== null })}</p>
${r.note ? html`<p class="label">They said</p><blockquote>${r.note}</blockquote>` : ""}
${
  r.excerpt
    ? html`<p class="label warn">Message they handed in — UNVERIFIED: the reporter's own copy, not proof of what was said</p>
<blockquote class="excerpt">${r.excerpt}</blockquote>`
    : r.hasEvidence
      ? ""
      : html`<p class="muted">No message attached${r.hasFrame ? " (an encrypted frame is attached)" : ""}.</p>`
}
${
  r.hasEvidence
    ? html`<p class="label warn">A reported file is attached, sealed to the moderation key. It is never shown here: download it and open it only with the review tool, on a machine with no access to production.</p>
<p><a href="/reports/${r.id}/evidence" download>Download sealed file</a> · <a href="/uploads">Upload log</a></p>`
    : ""
}
${actions}
<p class="muted small">report <code>${r.id}</code></p>
</article>`;
}

export function reportsPage(p: Page, reports: AdminReport[], show: "open" | "handled"): Html {
  const open = show === "open";
  const switcher = html`<p class="switch">
<a href="/reports" class="${open ? "on" : ""}">Open</a> · <a href="/reports?show=handled" class="${open ? "" : "on"}">Recently handled</a>
</p>`;
  const empty = html`<p class="empty">${open ? "No open reports. Nothing to do." : "Nothing handled yet."}</p>`;
  const intro = open
    ? html`<p class="muted">Oldest first. Act within 24 hours: the EULA promises it. Reports are deleted 90 days after they are filed.</p>`
    : "";
  return layout(
    p,
    "reports",
    html`<h1>Reports</h1>${switcher}${intro}${reports.length ? reports.map((r) => reportCard(p, r, open)) : empty}`,
  );
}

export function usersPage(p: Page, users: AdminUser[], search: string, page: number, pageSize: number): Html {
  const rows = users.map(
    (u) => html`<tr>
<td><a href="/users/${u.id}">${u.username ? html`@${u.username}` : html`<span class="muted">no username</span>`}</a></td>
<td>${time(u.createdAt, p.now)}</td>
<td class="num">${u.friends}</td>
<td class="num">${u.openReports ? html`<span class="tag bad">${u.openReports} open</span> ` : ""}${u.reports}</td>
<td class="actions">${button(p, `/users/${u.id}/delete`, "Delete…", { cls: "quiet" })}${button(p, `/users/${u.id}/ban`, "Ban…", { cls: "danger" })}</td>
</tr>`,
  );
  const q = search ? `&q=${encodeURIComponent(search)}` : "";
  const pager = html`<p class="pager">
${page > 1 ? html`<a href="/users?page=${page - 1}${q}">← Newer</a>` : ""}
${users.length === pageSize ? html`<a href="/users?page=${page + 1}${q}">Older →</a>` : ""}
</p>`;
  return layout(
    p,
    "users",
    html`<h1>Users</h1>
<form method="get" action="/users" class="search">
<input type="search" name="q" value="${search}" placeholder="username, or the start of an id" autofocus>
<button>Search</button>${search ? html` <a href="/users">clear</a>` : ""}
</form>
${
  users.length
    ? html`<table>
<thead><tr><th>Username</th><th>Joined</th><th class="num">Friends</th><th class="num">Reports</th><th></th></tr></thead>
<tbody>${rows}</tbody>
</table>${pager}`
    : html`<p class="empty">${search ? "No account matches." : "No accounts yet."}</p>`
}`,
  );
}

export function userPage(p: Page, u: AdminUser, reports: AdminReport[]): Html {
  return layout(
    p,
    "users",
    html`<p><a href="/users">← Users</a></p>
<h1>${u.username ? html`@${u.username}` : html`<span class="muted">no username</span>`}</h1>
<dl>
<dt>Id</dt><dd><code>${u.id}</code></dd>
<dt>Joined</dt><dd>${when(u.createdAt)} (${ago(u.createdAt, p.now)})</dd>
<dt>Friends</dt><dd>${u.friends}</dd>
<dt>Reports against</dt><dd>${u.reports} (${u.openReports} open)</dd>
</dl>
<div class="actions">${button(p, `/users/${u.id}/delete`, "Delete account…", { cls: "quiet" })}${button(p, `/users/${u.id}/ban`, "Ban…", { cls: "danger" })}</div>
${reports.length ? html`<h2>Reports against this account</h2>${reports.map((r) => reportCard(p, r, r.handledAt === null))}` : ""}`,
  );
}

/**
 * The upload log for one blob id: who uploaded it and the hash the review
 * tool checks a reported file against.
 */
export function uploadPage(p: Page, blobId: string, upload: AdminUpload | null): Html {
  const found = upload
    ? html`<table>
<tbody>
<tr><th>Uploaded by</th><td><a href="/users/${upload.uploaderId}">${upload.uploaderUsername ? html`@${upload.uploaderUsername}` : short(upload.uploaderId)}</a> <code class="muted">${upload.uploaderId}</code></td></tr>
<tr><th>Logged SHA-256</th><td><code>${upload.sha256}</code></td></tr>
<tr><th>Size</th><td>${String(upload.size)} bytes</td></tr>
<tr><th>Uploaded</th><td>${time(upload.createdAt, p.now)}</td></tr>
<tr><th>Deleted</th><td>${upload.deletedAt ? time(upload.deletedAt, p.now) : "not yet"}</td></tr>
</tbody>
</table>
<p class="muted">Give the review tool this SHA-256. It says ATTRIBUTED only if the reported file, resealed under its pointer, is exactly this upload.</p>`
    : blobId
      ? html`<p class="empty">No upload logged for that blob id. It may have lapsed after 90 days.</p>`
      : "";
  return layout(
    p,
    "reports",
    html`<h1>Upload log</h1>
<form method="get" action="/uploads" class="search">
<input type="text" name="blob" value="${blobId}" placeholder="blob id the review tool printed" pattern="[0-9a-f]{64}" required>
<button>Look up</button>
</form>
${found}`,
  );
}

export function bansPage(p: Page, bans: AdminBan[]): Html {
  const rows = bans.map(
    (b) => html`<tr>
<td>${b.username ? html`@${b.username}` : html`<span class="muted">no username</span>`} <code class="muted">${short(b.id)}</code></td>
<td>${time(b.bannedAt, p.now)}</td>
<td class="actions">${button(p, `/bans/${b.id}/unban`, "Lift ban", { cls: "quiet" })}</td>
</tr>`,
  );
  return layout(
    p,
    "bans",
    html`<h1>Bans</h1>
<form method="post" action="/bans" class="search">
<input type="hidden" name="csrf" value="${p.csrf}">
<input type="text" name="who" placeholder="username or id to ban" required>
<button class="danger">Ban…</button>
</form>
<p class="muted">A banned key cannot sign in again. Someone who reinstalls the app gets a new key, and so a new identity: a ban cannot follow a person. The username shown is the one the account had when it was banned; it is free for anyone to take.</p>
${
  bans.length
    ? html`<table>
<thead><tr><th>Account</th><th>Banned</th><th></th></tr></thead>
<tbody>${rows}</tbody>
</table>`
    : html`<p class="empty">No bans.</p>`
}`,
  );
}

export interface Confirmation {
  title: string;
  /** What will happen, one item per line. */
  consequences: string[];
  action: string;
  fields: Record<string, string>;
  confirmLabel: string;
  back: string;
}

/** The page every destructive action goes through: a second post with `confirm=yes`. */
export function confirmPage(p: Page, tab: Tab, c: Confirmation): Html {
  return layout(
    p,
    tab,
    html`<h1>${c.title}</h1>
<ul class="consequences">${c.consequences.map((s) => html`<li>${s}</li>`)}</ul>
<div class="actions">
${button(p, c.action, c.confirmLabel, { cls: "danger", fields: { ...c.fields, confirm: "yes" } })}
<a href="${c.back}" class="cancel">Cancel</a>
</div>`,
  );
}

export function messagePage(p: Page, tab: Tab, title: string, message: string): Html {
  return layout(p, tab, html`<h1>${title}</h1><p>${message}</p><p><a href="/${tab}">Back</a></p>`);
}

export const STYLE = `
:root { color-scheme: light dark; --bg:#fafafa; --fg:#1a1a1a; --muted:#6b6b6b; --line:#e2e2e2; --card:#fff;
  --accent:#2457d6; --bad:#b42318; --bad-bg:#fdecea; --warn:#8a5a00; --warn-bg:#fff4d6; --ok:#146c2e; --ok-bg:#e6f4ea; }
@media (prefers-color-scheme: dark) { :root { --bg:#141414; --fg:#ececec; --muted:#9a9a9a; --line:#2c2c2c; --card:#1d1d1d;
  --accent:#7aa2ff; --bad:#ff8a80; --bad-bg:#3a1714; --warn:#ffd27a; --warn-bg:#3a2c0a; --ok:#8fd5a0; --ok-bg:#12301b; } }
* { box-sizing: border-box; }
body { margin:0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
header { display:flex; gap:2rem; align-items:center; padding:.75rem 1.5rem; border-bottom:1px solid var(--line); background:var(--card); position:sticky; top:0; }
nav { display:flex; gap:.25rem; }
nav a { padding:.35rem .75rem; border-radius:6px; color:var(--fg); text-decoration:none; }
nav a.on { background:var(--bg); font-weight:600; }
nav .n { color:var(--muted); font-variant-numeric:tabular-nums; margin-left:.2rem; }
main { max-width:960px; margin:0 auto; padding:1.5rem; }
h1 { font-size:1.4rem; margin:.2rem 0 1rem; }
h2 { font-size:1.1rem; margin-top:2rem; }
a { color:var(--accent); }
code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; }
.muted { color:var(--muted); }
.small { font-size:12px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:1rem 1.25rem; margin-bottom:1rem; }
.card p { margin:.35rem 0; }
.row { display:flex; gap:.5rem; align-items:center; }
.right { margin-left:auto; }
.label { color:var(--muted); font-size:13px; margin-right:.4rem; }
.label.warn { color:var(--warn); font-weight:600; }
blockquote { margin:.25rem 0 .75rem; padding:.5rem .75rem; border-left:3px solid var(--line); white-space:pre-wrap; overflow-wrap:anywhere; }
blockquote.excerpt { border-left-color:var(--warn); background:var(--warn-bg); }
.tag { display:inline-block; font-size:12px; padding:.05rem .5rem; border-radius:99px; background:var(--bg); border:1px solid var(--line); }
.tag.ok { color:var(--ok); background:var(--ok-bg); border-color:transparent; }
.tag.bad, .cat-csae, .cat-sexual, .cat-violence { color:var(--bad); background:var(--bad-bg); border-color:transparent; }
.actions { display:flex; gap:.4rem; flex-wrap:wrap; align-items:center; margin-top:.75rem; }
td.actions { margin:0; justify-content:flex-end; }
form.inline { display:inline; margin:0; }
button { font:inherit; padding:.35rem .8rem; border-radius:6px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; }
button:hover { border-color:var(--accent); }
button.danger { background:var(--bad); color:#fff; border-color:var(--bad); }
button.quiet { color:var(--muted); }
.help { font-size:12px; color:var(--muted); display:flex; flex-wrap:wrap; gap:.25rem 1rem; }
.flash { padding:.6rem .9rem; border-radius:8px; }
.flash.ok { background:var(--ok-bg); color:var(--ok); }
.flash.warn { background:var(--warn-bg); color:var(--warn); }
.empty { padding:2rem; text-align:center; color:var(--muted); border:1px dashed var(--line); border-radius:10px; }
.switch a { text-decoration:none; } .switch a.on { font-weight:600; color:var(--fg); }
table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
th, td { text-align:left; padding:.5rem .75rem; border-bottom:1px solid var(--line); vertical-align:middle; }
th { font-size:12px; color:var(--muted); font-weight:500; text-transform:uppercase; letter-spacing:.03em; }
.num { text-align:right; font-variant-numeric:tabular-nums; }
form.search { display:flex; gap:.5rem; margin-bottom:1rem; align-items:center; }
form.search input { flex:1; font:inherit; padding:.4rem .6rem; border-radius:6px; border:1px solid var(--line); background:var(--card); color:var(--fg); }
.pager { display:flex; justify-content:space-between; }
dl { display:grid; grid-template-columns:max-content 1fr; gap:.3rem 1.25rem; }
dt { color:var(--muted); } dd { margin:0; overflow-wrap:anywhere; }
table + h2, table + h3 { margin-top:2rem; }
h3 { font-size:.95rem; margin:1.25rem 0 .4rem; }
td.bad { color:var(--bad); font-weight:600; }
.nowrap { white-space:nowrap; }
.objectives { display:flex; gap:.4rem; flex-wrap:wrap; margin:.5rem 0 1rem; }
.consequences li { margin:.3rem 0; }
.cancel { margin-left:.5rem; }
`;
