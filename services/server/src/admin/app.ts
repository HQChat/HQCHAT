/**
 * The admin dashboard's HTTP handler. It has no login of its own: it listens
 * on a unix socket only root can open (main.ts), reached through the
 * operator's SSH tunnel, so whoever reaches it is root on the app host.
 *
 * What it guards against is the operator's own browser being used against it:
 *   * Host must be a loopback name, so a DNS-rebinding page cannot read it;
 *   * every POST must come from this origin (Origin, Sec-Fetch-Site) and carry
 *     this process's CSRF token, so another tab cannot submit its forms;
 *   * the CSP allows no script and no outside resource at all.
 * Every destructive action asks once more before it acts.
 */

import * as crypto from "node:crypto";
import type * as http from "node:http";
import { logger } from "@hqchat/common/logger";
import { type AdminUser, DB } from "../server/db/api";
import { type Enforcement, isDisposition, removeAccount, resolveReport } from "./actions";
import { HISTORY_HOURS, simPage } from "./sim-views";
import {
  bansPage,
  confirmPage,
  type Html,
  messagePage,
  type Page,
  reportsPage,
  STYLE,
  type Tab,
  uploadPage,
  userPage,
  usersPage,
} from "./views";

const PAGE_SIZE = 50;
const MAX_FORM_BYTES = 16 * 1024;
const ID_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Not no-referrer: under that policy a browser posts forms with `Origin: null`,
// which `sameOrigin` must refuse.
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export interface AdminOptions {
  enforce: Enforcement;
  /** The token every form carries; random per process unless a test fixes it. */
  csrf?: string;
  now?: () => Date;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The host name without its port, or null when the header is missing or malformed. */
export function hostName(host: string | undefined): string | null {
  if (!host) return null;
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(host.trim());
  return m?.[1]?.toLowerCase() ?? null;
}

/** Whether a POST provably comes from a page of this dashboard. */
export function sameOrigin(req: http.IncomingMessage): boolean {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (!host || !origin) return false;
  if (origin !== `http://${host}`) return false;
  const site = req.headers["sec-fetch-site"];
  return site === undefined || site === "same-origin";
}

function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const type = (req.headers["content-type"] || "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") {
      reject(new HttpError(415, "expected a form"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_FORM_BYTES) {
        reject(new HttpError(413, "form too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

function tokenMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const FLASHES: Record<string, (who: string) => { kind: "ok" | "warn"; message: string }> = {
  deleted: (w) => ({ kind: "ok", message: `Deleted ${w}.` }),
  banned: (w) => ({ kind: "ok", message: `Banned ${w}.` }),
  unbanned: (w) => ({ kind: "ok", message: `Lifted the ban on ${w}. Their key can sign in again, as a new account.` }),
  resolved: (w) => ({ kind: "ok", message: `Report closed: ${w}.` }),
  offline: (w) => ({ kind: "warn", message: `${w} — but the broker could not disconnect them; they may be offline.` }),
};

const named = (username: string | null, id: string) => (username ? `@${username}` : `${id.slice(0, 12)}…`);

/** The `?ok=` redirect after an action, so a reload does not repeat it. */
function done(res: http.ServerResponse, path: string, flash: keyof typeof FLASHES, who: string): void {
  const sep = path.includes("?") ? "&" : "?";
  res.writeHead(303, { location: `${path}${sep}ok=${flash}&who=${encodeURIComponent(who)}`, ...SECURITY_HEADERS });
  res.end();
}

export function createAdminHandler(opts: AdminOptions): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const csrf = opts.csrf ?? crypto.randomBytes(32).toString("base64url");
  const now = opts.now ?? (() => new Date());
  const { enforce } = opts;

  async function page(title: string, url: URL): Promise<Page> {
    const ok = url.searchParams.get("ok") ?? "";
    const flashOf = Object.hasOwn(FLASHES, ok) ? FLASHES[ok] : undefined;
    return {
      title,
      stats: await DB.adminStats(),
      csrf,
      now: now(),
      flash: flashOf?.(url.searchParams.get("who") ?? "the account"),
    };
  }

  function send(res: http.ServerResponse, status: number, body: Html | string, type = "text/html; charset=utf-8") {
    res.writeHead(status, { "content-type": type, ...SECURITY_HEADERS });
    res.end(String(body));
  }

  async function get(url: URL, res: http.ServerResponse): Promise<void> {
    const path = url.pathname;
    if (path === "/style.css") return send(res, 200, STYLE, "text/css; charset=utf-8");
    if (path === "/") {
      res.writeHead(302, { location: "/reports", ...SECURITY_HEADERS });
      res.end();
      return;
    }
    if (path === "/reports") {
      const show = url.searchParams.get("show") === "handled" ? "handled" : "open";
      return send(res, 200, reportsPage(await page("Reports", url), await DB.adminReports({ state: show }), show));
    }
    if (path === "/users") {
      const search = (url.searchParams.get("q") ?? "").slice(0, 64);
      const n = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
      const users = await DB.adminUsers(search, PAGE_SIZE, (n - 1) * PAGE_SIZE);
      return send(res, 200, usersPage(await page("Users", url), users, search, n, PAGE_SIZE));
    }
    const evidence = /^\/reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/evidence$/.exec(path);
    if (evidence?.[1]) {
      // Sealed bytes only; the dashboard never decrypts or renders a file.
      const sealed = await DB.adminReportEvidence(evidence[1]);
      if (!sealed) throw new HttpError(404, "No sealed file for this report. It may have lapsed.");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="report-${evidence[1]}.hqcr"`,
        ...SECURITY_HEADERS,
      });
      res.end(sealed);
      return;
    }
    const user = /^\/users\/([0-9a-f]{64})$/.exec(path);
    if (user?.[1]) {
      const u = await DB.adminUser(user[1]);
      if (!u) throw new HttpError(404, "No such account. It may have been deleted.");
      const against = await DB.adminReports({ state: "all", reportedId: u.id }, 200);
      return send(res, 200, userPage(await page(u.username ? `@${u.username}` : "Account", url), u, against));
    }
    if (path === "/uploads") {
      const blob = (url.searchParams.get("blob") ?? "").trim().toLowerCase();
      const valid = /^[0-9a-f]{64}$/.test(blob) ? blob : "";
      return send(
        res,
        200,
        uploadPage(await page("Upload log", url), valid, valid ? await DB.adminUpload(valid) : null),
      );
    }
    if (path === "/bans") return send(res, 200, bansPage(await page("Bans", url), await DB.adminBans()));
    if (path === "/sim") {
      const p = await page("Sims", url);
      const since = new Date(p.now.getTime() - (HISTORY_HOURS + 1) * 3_600_000);
      return send(res, 200, simPage(p, await DB.adminSimReports(since)));
    }
    throw new HttpError(404, "Not found.");
  }

  /** The account a ban or delete names, which must exist. */
  async function account(id: string) {
    const u = await DB.adminUser(id);
    if (!u) throw new HttpError(404, "No such account. It may already have been deleted.");
    return u;
  }

  /** The confirmation a delete or ban goes through; its form posts to the user's action. */
  async function confirmRemoval(res: http.ServerResponse, url: URL, u: AdminUser, ban: boolean): Promise<void> {
    const name = named(u.username, u.id);
    return send(
      res,
      200,
      confirmPage(await page(ban ? "Ban" : "Delete", url), "users", {
        title: ban ? `Ban ${name}?` : `Delete ${name}?`,
        consequences: [
          `Deletes the account: its ${u.friends} friendship(s), invites, prekeys, push tokens and sessions.`,
          ban
            ? "Refuses their key from now on. A reinstall makes a new key, and so a new account."
            : "Their key can sign in again later, as a new, empty account.",
          "Disconnects them now and takes their former friends off the shared conversations.",
          "Reports filed against them, and blocks others placed on them, are kept.",
          "This cannot be undone.",
        ],
        action: `/users/${u.id}/${ban ? "ban" : "delete"}`,
        fields: {},
        confirmLabel: ban ? `Ban ${name}` : `Delete ${name}`,
        back: `/users/${u.id}`,
      }),
    );
  }

  async function post(url: URL, form: URLSearchParams, res: http.ServerResponse): Promise<void> {
    const path = url.pathname;
    const confirmed = form.get("confirm") === "yes";

    const resolve = /^\/reports\/([0-9a-f-]{36})\/resolve$/.exec(path);
    if (resolve?.[1] && UUID_RE.test(resolve[1])) {
      const reportId = resolve[1];
      const disposition = form.get("disposition") ?? "";
      if (!isDisposition(disposition)) throw new HttpError(400, "Unknown decision.");
      if (disposition === "banned" && !confirmed) {
        const [r] = await DB.adminReports({ state: "open", id: reportId }, 1);
        if (!r) throw new HttpError(409, "This report is no longer open: somebody already handled it.");
        const name = named(r.reportedUsername, r.reportedId);
        return send(
          res,
          200,
          confirmPage(await page("Ban", url), "reports", {
            title: `Ban ${name}?`,
            consequences: [
              `Deletes ${name}'s account: friendships, invites, prekeys, push tokens and sessions.`,
              "Refuses their key from now on. A reinstall makes a new key, and so a new account.",
              "Disconnects them now and takes their former friends off the shared conversations.",
              "Closes this report as banned. Their username becomes free for anyone to take.",
            ],
            action: path,
            fields: { disposition },
            confirmLabel: `Ban ${name}`,
            back: "/reports",
          }),
        );
      }
      const [before] = await DB.adminReports({ state: "open", id: reportId }, 1);
      const out = await resolveReport(reportId, disposition, enforce);
      if (!out.ok) throw new HttpError(409, "This report is no longer open: somebody already handled it.");
      const who = before ? named(before.reportedUsername, before.reportedId) : "the account";
      const label = `${who} ${disposition}`;
      return done(res, "/reports", out.disconnected === false ? "offline" : "resolved", label);
    }

    const userAction = /^\/users\/([0-9a-f]{64})\/(delete|ban)$/.exec(path);
    if (userAction?.[1] && userAction[2]) {
      const u = await account(userAction[1]);
      const ban = userAction[2] === "ban";
      const name = named(u.username, u.id);
      if (!confirmed) return confirmRemoval(res, url, u, ban);
      const out = await removeAccount(u.id, { ban }, enforce);
      const label = ban ? `Banned ${name}` : `Deleted ${name}`;
      return done(
        res,
        "/users",
        out.disconnected ? (ban ? "banned" : "deleted") : "offline",
        out.disconnected ? name : label,
      );
    }

    if (path === "/bans") {
      const who = (form.get("who") ?? "").trim().replace(/^@/, "");
      const id = who ? await DB.resolveToId(who) : null;
      if (!id || !ID_RE.test(id)) throw new HttpError(404, `No account is called "${who}".`);
      const u = await DB.adminUser(id);
      if (!u) throw new HttpError(404, "No such account. It may already have been deleted.");
      return confirmRemoval(res, url, u, true);
    }

    const unban = /^\/bans\/([0-9a-f]{64})\/unban$/.exec(path);
    if (unban?.[1]) {
      const b = (await DB.adminBans(1000)).find((x) => x.id === unban[1]);
      if (!(await DB.unbanUser(unban[1]))) throw new HttpError(404, "That id is not banned.");
      logger.info("[admin] ban lifted");
      return done(res, "/bans", "unbanned", named(b?.username ?? null, unban[1]));
    }

    throw new HttpError(404, "Not found.");
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = hostName(req.headers.host);
    if (!host || !LOOPBACK_HOSTS.has(host)) throw new HttpError(421, "Open this dashboard through the SSH tunnel.");
    const url = new URL(req.url ?? "/", "http://admin.invalid");
    if (req.method === "GET" || req.method === "HEAD") return get(url, res);
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
    if (!sameOrigin(req)) throw new HttpError(403, "Refused: this form did not come from the dashboard.");
    const form = await readForm(req);
    if (!tokenMatches(form.get("csrf"), csrf)) {
      throw new HttpError(403, "Refused: the page was stale. Reload it and try again.");
    }
    return post(url, form, res);
  }

  return (req, res) => {
    handle(req, res).catch(async (e: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError && (e.status === 421 || e.status === 403 || e.status >= 413)) {
        return send(res, e.status, e.message, "text/plain; charset=utf-8");
      }
      if (e instanceof HttpError) {
        const at = (prefix: string) => req.url?.startsWith(prefix);
        const tab: Tab = at("/users") ? "users" : at("/bans") ? "bans" : at("/sim") ? "sim" : "reports";
        try {
          const p = await page("Error", new URL("http://admin.invalid/"));
          return send(res, e.status, messagePage(p, tab, e.status === 404 ? "Not found" : "Refused", e.message));
        } catch {
          return send(res, e.status, e.message, "text/plain; charset=utf-8");
        }
      }
      logger.error(e instanceof Error ? e : new Error(String(e)), "[admin] request failed");
      send(res, 500, "Something failed; the server log has the details.", "text/plain; charset=utf-8");
    });
  };
}
