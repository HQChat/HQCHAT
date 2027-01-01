/**
 * The announcement and its editor, apart from the pages so that what guards
 * the editor (the password check and the count of attempts) reads in one
 * place. index.js routes the three paths here and lends the page frame.
 *
 * One announcement at a time, written by the team for every user: shown as a
 * page at /announcement, and published at /announcement.json in the fixed
 * format the apps read (version 1):
 *
 *   { "version": 1, "announcement": { "id", "text", "publishedAt" } | null }
 *
 * `id` changes with every publish (the app shows each id once until dismissed),
 * `text` is plain text with line breaks (never HTML: the page escapes it, the
 * app draws it as text), `publishedAt` is ISO 8601 UTC.
 *
 * /announcement/edit publishes or clears it, behind a password. The Worker
 * holds only its PBKDF2 hash (the ANNOUNCE_PASSWORD_HASH secret, made by
 * apps/site/scripts/hash-password.mjs); without it, editing is off. Password
 * attempts are counted per address (limits.js): each one is counted before the
 * password is looked at, and past ANNOUNCE_MAX_FAILURES in ANNOUNCE_LOCKOUT_S
 * that address is refused before any hashing. The right password starts the
 * count again.
 */

import { clear, take } from "./limits.js";

const ANNOUNCE_KEY = "current";
const ANNOUNCE_MAX = 2000;
const ANNOUNCE_MAX_FAILURES = 5;
const ANNOUNCE_LOCKOUT_S = 15 * 60;
const ANNOUNCE_SCOPE = "editor";
const ANNOUNCE_CACHE_S = 60;

/** Text made safe to place in a page. */
export const html = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The published announcement, or null; null too when the store is missing or unreadable. */
async function currentAnnouncement(env) {
  const raw = await env?.ANNOUNCEMENTS?.get(ANNOUNCE_KEY);
  if (!raw) return null;
  try {
    const a = JSON.parse(raw);
    return typeof a?.id === "string" && typeof a?.text === "string" && typeof a?.publishedAt === "string" ? a : null;
  } catch {
    return null;
  }
}

export const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * Whether `password` matches `stored` ("pbkdf2-sha256$<iterations>$<salt>$<hash>",
 * base64url). The derived bits are compared in full, without an early exit.
 */
async function passwordMatches(password, stored) {
  const parts = String(stored ?? "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100_000) return false;
  const salt = fromB64url(parts[2]);
  const expected = fromB64url(parts[3]);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, expected.length * 8),
  );
  let diff = bits.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

const announcementBody = (a) =>
  a
    ? `<p class="updated">published ${html(a.publishedAt.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC"))}</p>
  <div class="announcement">${html(a.text).replace(/\n/g, "<br>")}</div>`
    : `<p class="updated">nothing to announce right now.</p>`;

/**
 * Whether a POST comes from this site's own page. Browsers send
 * `Sec-Fetch-Site` whatever the referrer policy; without it, the `Origin` must
 * be this site's. A missing origin (a client that is not a browser) passes:
 * the password is what stops it.
 */
export function fromThisSite(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

/**
 * The three routes, drawn in the site's frame: `shell` wraps a page's body and
 * `headers` are the security headers every answer carries (both in index.js).
 */
export function announcementRoutes({ shell, headers: HEADERS }) {
  async function announcementPage(env) {
    const a = await currentAnnouncement(env);
    return new Response(
      shell(
        {
          title: "announcement",
          path: "announcement",
          desc: "The Frncaa team's current announcement to everyone who uses the app.",
          indexable: false,
        },
        `<div class="doc">
  <h1>announcement</h1>
  ${announcementBody(a)}
</div>`,
      ),
      {
        headers: {
          ...HEADERS,
          "content-type": "text/html; charset=utf-8",
          "cache-control": `public, max-age=${ANNOUNCE_CACHE_S}`,
        },
      },
    );
  }

  async function announcementFeed(env) {
    const a = await currentAnnouncement(env);
    const body = JSON.stringify({
      version: 1,
      announcement: a && { id: a.id, text: a.text, publishedAt: a.publishedAt },
    });
    return new Response(body, {
      headers: {
        ...HEADERS,
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${ANNOUNCE_CACHE_S}`,
      },
    });
  }

  function editPage(current, message, status = 200) {
    return new Response(
      shell(
        {
          title: "edit announcement",
          path: "announcement/edit",
          desc: "Publish or clear the Frncaa announcement.",
          indexable: false,
        },
        `<div class="doc">
  <h1>edit announcement</h1>
  ${message ? `<p class="updated">${html(message)}</p>` : ""}
  <p>now published:</p>
  ${announcementBody(current)}
  <form method="post" action="/announcement/edit">
    <p><label>text, plain, up to ${ANNOUNCE_MAX} characters<br>
    <textarea name="text" rows="10" cols="60" maxlength="${ANNOUNCE_MAX}">${html(current?.text ?? "")}</textarea></label></p>
    <p><label>password<br><input type="password" name="password" autocomplete="current-password" required></label></p>
    <p><button type="submit" name="action" value="publish">publish</button>
    <button type="submit" name="action" value="clear">clear</button></p>
  </form>
</div>`,
      ),
      {
        status,
        headers: {
          ...HEADERS,
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          // The site's no-referrer makes a browser send `Origin: null` on this
          // form's own POST; same-origin keeps the real origin on it.
          "referrer-policy": "same-origin",
        },
      },
    );
  }

  async function editAnnouncement(request, env) {
    const store = env?.ANNOUNCEMENTS;
    if (!store || !env?.COUNTERS || !env?.ANNOUNCE_PASSWORD_HASH)
      return editPage(null, "editing is not set up on this deployment.", 503);
    const current = await currentAnnouncement(env);
    if (request.method === "GET") return editPage(current, "");
    if (request.method !== "POST") return editPage(current, "use the form.", 405);
    // The form is only ever posted from this page.
    if (!fromThisSite(request)) return editPage(current, "refused: another site sent this.", 403);

    let form;
    try {
      form = await request.formData();
    } catch {
      return editPage(current, "the form could not be read.", 400);
    }

    // The attempt is counted first; only a counted attempt reaches the hash.
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const failKey = `fail:${ip}`;
    const attempt = await take(env, ANNOUNCE_SCOPE, [
      { key: failKey, limit: ANNOUNCE_MAX_FAILURES, ttlS: ANNOUNCE_LOCKOUT_S },
    ]);
    if (attempt.over === 0) return editPage(current, "too many wrong passwords; try again later.", 429);
    if (!attempt.ok) return editPage(current, "the editor cannot count attempts just now; try again later.", 503);
    if (!(await passwordMatches(String(form.get("password") ?? ""), env.ANNOUNCE_PASSWORD_HASH)))
      return editPage(current, "wrong password.", 403);
    await clear(env, ANNOUNCE_SCOPE, failKey);

    const action = String(form.get("action") ?? "");
    if (action === "clear") {
      await store.delete(ANNOUNCE_KEY);
      return editPage(null, "cleared. the apps stop showing it within a few minutes.");
    }
    if (action !== "publish") return editPage(current, "choose publish or clear.", 400);
    const text = String(form.get("text") ?? "")
      .replace(/\r\n?/g, "\n")
      .trim();
    if (!text) return editPage(current, "nothing to publish; use clear to remove it.", 400);
    if (text.length > ANNOUNCE_MAX)
      return editPage(current, `that is ${text.length} characters; the most is ${ANNOUNCE_MAX}.`, 400);
    const publishedAt = new Date().toISOString();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${publishedAt}\n${text}`));
    const announcement = { id: b64url(digest).slice(0, 16), text, publishedAt };
    await store.put(ANNOUNCE_KEY, JSON.stringify(announcement));
    return editPage(announcement, "published. the apps show it within a few minutes.");
  }

  return { page: announcementPage, feed: announcementFeed, edit: editAnnouncement };
}
