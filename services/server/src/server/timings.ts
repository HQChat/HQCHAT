/**
 * How long requests take, by route, as one journal line a minute. Nothing in
 * it says who asked: a route is a method and a path with every variable part
 * taken out.
 */

/** Routes told apart within one line; the rest are counted together. */
const MAX_ROUTES = 48;
/** Routes named in a line, the ones that took the most time first. */
const SHOWN = 12;
/** A request is counted as slow from here on. */
const SLOW_MS = 1000;

interface Tally {
  n: number;
  totalMs: number;
  maxMs: number;
  slow: number;
  /** Requests the web host passed on without the edge's certificate verified. */
  unverified: number;
}

/**
 * The route of a request: its method and its path, the query left out and
 * any part that is not a short lowercase word replaced, so an id, a name or
 * a path somebody made up never reaches the journal.
 */
export function routeOf(method: string, url: string): string {
  const path = url.split("?", 1)[0] as string;
  const parts = path.split("/").slice(1, 5);
  const named = parts.map((p) => (/^[a-z-]{0,16}$/.test(p) ? p : ":x"));
  const verb = /^[A-Z]{1,7}$/.test(method) ? method : "OTHER";
  return `${verb} /${named.join("/")}${path.split("/").length > 5 ? "/…" : ""}`;
}

export class Timings {
  private routes = new Map<string, Tally>();

  /**
   * Counts one request of `route` that took `ms`. `unverified` says the web
   * host asked the edge for its certificate and did not get one it could
   * verify (infra/nixos/modules/nginx.nix).
   */
  note(route: string, ms: number, unverified = false): void {
    const key = this.routes.has(route) || this.routes.size < MAX_ROUTES ? route : "other";
    const t = this.routes.get(key) ?? { n: 0, totalMs: 0, maxMs: 0, slow: 0, unverified: 0 };
    t.n++;
    t.totalMs += ms;
    t.maxMs = Math.max(t.maxMs, ms);
    if (ms >= SLOW_MS) t.slow++;
    if (unverified) t.unverified++;
    this.routes.set(key, t);
  }

  /** The line for what was counted since the last one, and a fresh start; null when nothing was. */
  line(): string | null {
    if (!this.routes.size) return null;
    const all = [...this.routes.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs);
    this.routes = new Map();
    const requests = all.reduce((n, [, t]) => n + t.n, 0);
    const slow = all.reduce((n, [, t]) => n + t.slow, 0);
    const shown = all
      .slice(0, SHOWN)
      .map(([route, t]) => `${route} n=${t.n} avg=${Math.round(t.totalMs / t.n)}ms max=${Math.round(t.maxMs)}ms`);
    const rest = all.length > SHOWN ? `; and ${all.length - SHOWN} more routes` : "";
    // Said only when there were some: which routes are reached by something
    // other than the edge with its certificate.
    const bare = all.filter(([, t]) => t.unverified).sort((a, b) => b[1].unverified - a[1].unverified);
    const unverified = bare.length
      ? `; ${bare.reduce((n, [, t]) => n + t.unverified, 0)} without the edge's certificate: ${bare
          .slice(0, SHOWN)
          .map(([route, t]) => `${route} ${t.unverified}`)
          .join(", ")}`
      : "";
    return `[http] ${requests} requests, ${slow} of a second or more; ${shown.join("; ")}${rest}${unverified}`;
  }
}
