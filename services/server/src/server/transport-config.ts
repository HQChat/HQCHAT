import * as dns from "node:dns";
import * as fs from "node:fs";
import * as net from "node:net";
import { isPlainPath } from "../common/plain-path";

/**
 * What `GET /auth/transport` tells a client about the hqn/1 raw-TCP transport:
 * the gateway's host, its addresses, its port and the public keys to pin.
 * Advertised only when HQN_ENABLED=1, so the gateway can be provisioned before
 * clients use it.
 *
 *   HQN_ENABLED            "1" to advertise the gateway
 *   HQN_PUBLIC_HOST        the gateway's public host (DNS-only, not proxied)
 *   HQN_PUBLIC_ADDRS       its addresses, comma-separated; unset, the server
 *                          looks the host up itself
 *   HQN_PUBLIC_PORT        its port
 *   HQN_WS_PATH            the path of this domain where the web server hands
 *                          a WebSocket to the gateway; unset, none is offered
 *   HQN_GATEWAY_KEYS_URL   the gateway's own /keys, so advertised keys always
 *                          match the gateway's; unreachable means not advertised
 *   NOISE_PUBLIC_KEYS      `{ keys: [{ keyId, x25519, hqc }] }` inline, as
 *                          written by noise-gw-keys --public
 *   HIDE_ENABLED           "1" to pass on the gateway's description of the
 *                          hide carrier (docs/architecture/hide-transport.md)
 *   HIDE_PROFILE_FILE      a profile of what hide mode imitates, served with
 *                          that description in place of the one built into
 *                          the apps; unset or unreadable, none is served
 *
 * Nothing here is secret. Missing, malformed or unreachable configuration means
 * "no hqn", never an error, so clients fall back to WSS.
 *
 * The addresses are there so that a client dials the gateway without asking
 * the network for its name: a name lookup leaves the device in clear, and
 * hqn/1 has no other use for the name, since Noise proves the gateway by its
 * key. No address served means the client uses the name.
 *
 * The WebSocket path is for a client whose network lets no raw TCP through:
 * it runs hqn/1 inside that WebSocket, so whoever ends its TLS sees sealed
 * frames, where the broker's own WebSocket would show topics and the CONNECT.
 *
 * The hide carrier is described by the gateway itself, in the answer that
 * gives its keys: the path and the bounds are the ones that gateway holds a
 * session to, so no second copy of them can drift. It is opened with hqn/1's
 * keys, so it is described only beside them, and static keys describe none.
 */

export interface HqnPublicKey {
  keyId: number;
  x25519: string;
  hqc: string;
}
/** The hide carrier: its path on this domain and the bounds of a session. */
export interface HideDescription {
  path: string;
  /** Seconds without a request after which the gateway ends a session. */
  idle: number;
  /** Stream bytes either side holds out of order. */
  window: number;
  /** Seconds the gateway may keep a request waiting for something to send. */
  hold: number;
  /** The largest request body, and the largest answer a request may ask for. */
  body: number;
  /** What a session imitates, when this server retunes it. */
  profile?: HideProfile;
  /** The gateway sends and fetches its clients' files: without it, hide mode has none. */
  files?: true;
}

/** Nine values of a distribution, at evenly spaced quantiles. */
export type HideDist = number[];
/** One kind of burst: how many requests, the bytes each way, how long it lasts. */
export interface HideKind {
  requests: HideDist;
  up: HideDist;
  down: HideDist;
  lasts: HideDist;
}
/**
 * The behaviour hide mode imitates, as the apps read it
 * (core/hqchat-engine/src/hide_profile.rs). An app holds every value to
 * bounds of its own: what is served here changes what a session looks like,
 * never how much a phone can be made to send.
 */
export interface HideProfile {
  v: 1;
  deadline: number;
  open: HideKind;
  scroll: HideKind;
  fetch: HideKind;
  post: HideKind;
  pause: HideDist;
  rest: HideDist;
  more: HideDist;
  dwell: HideDist;
  pace: HideDist;
  weight: HideDist;
}
export interface TransportInfo {
  hqn: {
    enabled: boolean;
    host: string;
    addrs: string[];
    port: number;
    /** Present when the gateway also answers inside a WebSocket at this path. */
    ws?: string;
    keys: HqnPublicKey[];
  } | null;
  /** Present when the gateway carries sessions in request bodies. */
  hide?: HideDescription;
}

/** Looks a host name up: its addresses, IPv4 first. Rejects when there are none to be had. */
export type Lookup = (host: string) => Promise<string[]>;

type Env = NodeJS.ProcessEnv;

/** A client is given this many addresses at most: two of each family. */
const ADDRS_MAX = 4;

/**
 * The addresses known without asking anyone: those set by hand, or the host
 * itself when it is an address. Empty for a host that is only a name.
 */
function knownAddrs(env: Env, host: string): string[] {
  const set = (env.HQN_PUBLIC_ADDRS || "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => net.isIP(a) !== 0);
  if (set.length) return set.slice(0, ADDRS_MAX);
  return net.isIP(host) !== 0 ? [host] : [];
}

/**
 * The gateway's WebSocket path, when one is set and is a path and nothing
 * else: segments of letters, digits, `-` and `_`, not the broker's own.
 */
function wsPath(env: Env): { ws: string } | Record<string, never> {
  const path = (env.HQN_WS_PATH || "").trim();
  return isPlainPath(path) && path !== "/mqtt" ? { ws: path } : {};
}

function endpoint(env: Env): { host: string; addrs: string[]; port: number; ws?: string } | null {
  const host = (env.HQN_PUBLIC_HOST || "").trim();
  const port = Number(env.HQN_PUBLIC_PORT || 0);
  if (!host || !/^[A-Za-z0-9.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, addrs: knownAddrs(env, host), port, ...wsPath(env) };
}

/** Only well-formed keys survive; none at all means no hqn. */
export function validKeys(parsed: unknown): HqnPublicKey[] {
  const raw = (parsed as { keys?: unknown })?.keys;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      const k = (entry ?? {}) as Record<string, unknown>;
      const text = (v: unknown) => (typeof v === "string" ? v : "");
      return { keyId: Number(k.keyId), x25519: text(k.x25519), hqc: text(k.hqc) };
    })
    .filter(
      (k) =>
        Number.isInteger(k.keyId) &&
        k.keyId >= 0 &&
        k.keyId <= 255 &&
        Buffer.from(k.x25519, "base64").length === 32 &&
        Buffer.from(k.hqc, "base64").length === 7237,
    );
}

const KIB = 1024;

/**
 * The gateway's description of the hide carrier, when it is one: a plain
 * path that is neither the broker's nor the gateway's WebSocket, and bounds
 * inside what any build accepts. Anything else is no description.
 */
export function validHide(parsed: unknown, taken: string[]): HideDescription | null {
  const h = (parsed as { hide?: unknown })?.hide;
  if (typeof h !== "object" || h === null) return null;
  const { path, idle, window, hold, body } = h as Record<string, unknown>;
  const within = (n: unknown, least: number, most: number): n is number =>
    Number.isInteger(n) && (n as number) >= least && (n as number) <= most;
  if (!isPlainPath(path) || taken.includes(path)) return null;
  if (!within(idle, 1, 3600) || !within(hold, 0, 60)) return null;
  if (!within(window, 1, KIB * KIB) || !within(body, 16 * KIB, KIB * KIB)) return null;
  // Said only by a gateway that carries files; anything but `true` is not said.
  const files = (h as Record<string, unknown>).files === true;
  return { path, idle, window, hold, body, ...(files ? { files: true as const } : {}) };
}

const POINTS = 9;
const U32 = 0xffff_ffff;
const KINDS = ["open", "scroll", "fetch", "post"] as const;
const DISTS = ["pause", "rest", "more", "dwell", "pace", "weight"] as const;

function validDist(v: unknown): HideDist | null {
  const whole = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= U32;
  return Array.isArray(v) && v.length === POINTS && v.every(whole) ? (v as number[]) : null;
}

function validKind(v: unknown): HideKind | null {
  const k = (v ?? {}) as Record<string, unknown>;
  const [requests, up, down, lasts] = [k.requests, k.up, k.down, k.lasts].map(validDist);
  return requests && up && down && lasts ? { requests, up, down, lasts } : null;
}

/**
 * A profile an app would read: version 1, whole, every distribution nine
 * whole numbers. What a fit adds beside (its basis, its notes) is left out.
 * Anything else is no profile.
 */
export function validProfile(parsed: unknown): HideProfile | null {
  const p = (parsed ?? {}) as Record<string, unknown>;
  if (p.v !== 1 || !Number.isInteger(p.deadline) || (p.deadline as number) < 0) return null;
  const kinds = KINDS.map((name) => validKind(p[name]));
  const dists = DISTS.map((name) => validDist(p[name]));
  const [open, scroll, fetch, post] = kinds;
  const [pause, rest, more, dwell, pace, weight] = dists;
  if (!open || !scroll || !fetch || !post || !pause || !rest || !more || !dwell || !pace || !weight) return null;
  return { v: 1, deadline: p.deadline as number, open, scroll, fetch, post, pause, rest, more, dwell, pace, weight };
}

let profileCache: { file: string; profile: HideProfile | null; until: number } | null = null;

/** The profile this server serves: the file's, read again a minute later. */
function servedProfile(env: Env, now: number): HideProfile | null {
  const file = (env.HIDE_PROFILE_FILE || "").trim();
  if (!file) return null;
  if (profileCache && profileCache.file === file && now < profileCache.until) return profileCache.profile;
  let profile: HideProfile | null = null;
  try {
    profile = validProfile(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    /* unreadable → none: the apps use the one they were built with */
  }
  profileCache = { file, profile, until: now + GOOD_FOR_MS };
  return profile;
}

function staticKeys(env: Env): HqnPublicKey[] {
  try {
    if (env.NOISE_PUBLIC_KEYS) return validKeys(JSON.parse(env.NOISE_PUBLIC_KEYS));
    if (env.NOISE_PUBLIC_KEYS_FILE) return validKeys(JSON.parse(fs.readFileSync(env.NOISE_PUBLIC_KEYS_FILE, "utf8")));
  } catch {
    /* malformed → none */
  }
  return [];
}

/** The answer from static configuration only (no gateway fetch). */
export function transportInfo(env: Env = process.env): TransportInfo {
  const ep = endpoint(env);
  if (!ep || env.HQN_ENABLED !== "1") return { hqn: null };
  const keys = staticKeys(env);
  return keys.length ? { hqn: { enabled: true, ...ep, keys } } : { hqn: null };
}

const GOOD_FOR_MS = 60_000;
const BAD_FOR_MS = 10_000;
const FETCH_TIMEOUT_MS = 1_500;
let cache: { url: string; keys: HqnPublicKey[]; answer: unknown; until: number } | null = null;

const ADDRS_GOOD_FOR_MS = 5 * 60_000;
const ADDRS_BAD_FOR_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 1_500;
let addrCache: { host: string; addrs: string[]; until: number } | null = null;

/** Clears the cached gateway keys and addresses. */
export function __resetGatewayKeyCache(): void {
  cache = null;
  addrCache = null;
  profileCache = null;
}

/**
 * Address ranges no client on the internet can reach: private, loopback,
 * link-local, carrier NAT and unspecified. A resolver that answers one of
 * these for the gateway's name is describing this host's inside view. One
 * list per family: a list holding the IPv4-mapped range would match every
 * IPv4 address.
 */
const UNREACHABLE_V4 = new net.BlockList();
const UNREACHABLE_V6 = new net.BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const)
  UNREACHABLE_V4.addSubnet(prefix, bits, "ipv4");
for (const [prefix, bits] of [
  ["::", 127],
  ["::ffff:0:0", 96],
  ["fc00::", 7],
  ["fe80::", 10],
] as const)
  UNREACHABLE_V6.addSubnet(prefix, bits, "ipv6");

function reachable(addr: string): boolean {
  const family = net.isIP(addr);
  if (family === 4) return !UNREACHABLE_V4.check(addr, "ipv4");
  return family === 6 && !UNREACHABLE_V6.check(addr, "ipv6");
}

/**
 * A lookup of both families, IPv4 first; a family with no record is left
 * out. It asks the system's resolvers, or `servers` when given (a test's).
 */
export function resolverLookup(servers?: string[]): Lookup {
  return async (host) => {
    const resolver = new dns.promises.Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: 1 });
    if (servers) resolver.setServers(servers);
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    if (v4.status === "rejected" && v6.status === "rejected") throw v4.reason;
    return [...(v4.status === "fulfilled" ? v4.value : []), ...(v6.status === "fulfilled" ? v6.value : [])];
  };
}

const systemLookup = resolverLookup();

/** The gateway's addresses by its name: kept five minutes, a failure thirty seconds. */
async function lookedUpAddrs(host: string, now: number, lookup: Lookup): Promise<string[]> {
  if (addrCache && addrCache.host === host && addrCache.until > now) return addrCache.addrs;
  let addrs: string[] = [];
  try {
    addrs = (await lookup(host)).filter(reachable).slice(0, ADDRS_MAX);
  } catch {
    /* no answer → none; the client uses the name */
  }
  addrCache = { host, addrs, until: now + (addrs.length ? ADDRS_GOOD_FOR_MS : ADDRS_BAD_FOR_MS) };
  return addrs;
}

/** What the gateway says of itself: its keys, and its whole answer, where the carrier is described. */
async function gatewaySays(
  url: string,
  now: number,
  fetchImpl: typeof fetch,
): Promise<{ keys: HqnPublicKey[]; answer: unknown }> {
  if (cache && cache.url === url && cache.until > now) return cache;
  let keys: HqnPublicKey[] = [];
  let answer: unknown = null;
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (r.ok) {
      answer = await r.json();
      keys = validKeys(answer);
    }
  } catch {
    /* unreachable → none */
  }
  cache = { url, keys, answer, until: now + (keys.length ? GOOD_FOR_MS : BAD_FOR_MS) };
  return cache;
}

/**
 * What the route answers. With `HQN_GATEWAY_KEYS_URL` set, the keys come from
 * the gateway (cached a minute; a failure is retried after ten seconds), so an
 * unreachable gateway is simply not advertised. Otherwise static config. A
 * gateway known by name only is looked up here, once for every client. The
 * hide carrier is in the answer when HIDE_ENABLED=1 and the gateway describes
 * one; an answer without it is the answer of a server that has none.
 */
export async function resolveTransportInfo(
  env: Env = process.env,
  opts: { now?: number; fetchImpl?: typeof fetch; lookup?: Lookup } = {},
): Promise<TransportInfo> {
  const ep = endpoint(env);
  if (!ep || env.HQN_ENABLED !== "1") return { hqn: null };
  const now = opts.now ?? Date.now();
  const url = (env.HQN_GATEWAY_KEYS_URL || "").trim();
  const said = url ? await gatewaySays(url, now, opts.fetchImpl ?? fetch) : { keys: staticKeys(env), answer: null };
  if (!said.keys.length) return { hqn: null };
  const addrs = ep.addrs.length ? ep.addrs : await lookedUpAddrs(ep.host, now, opts.lookup ?? systemLookup);
  const carrier = env.HIDE_ENABLED === "1" ? validHide(said.answer, ["/mqtt", ep.ws ?? ""]) : null;
  const profile = carrier ? servedProfile(env, now) : null;
  const hide = carrier && profile ? { ...carrier, profile } : carrier;
  return { hqn: { enabled: true, ...ep, addrs, keys: said.keys }, ...(hide ? { hide } : {}) };
}
