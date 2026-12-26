import * as dns from "node:dns";
import * as fs from "node:fs";
import * as net from "node:net";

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
 */

export interface HqnPublicKey {
  keyId: number;
  x25519: string;
  hqc: string;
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
  const plain = /^(?:\/[A-Za-z0-9_-]+)+$/.test(path) && path.length <= 64 && path !== "/mqtt";
  return plain ? { ws: path } : {};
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
let cache: { url: string; keys: HqnPublicKey[]; until: number } | null = null;

const ADDRS_GOOD_FOR_MS = 5 * 60_000;
const ADDRS_BAD_FOR_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 1_500;
let addrCache: { host: string; addrs: string[]; until: number } | null = null;

/** Clears the cached gateway keys and addresses. */
export function __resetGatewayKeyCache(): void {
  cache = null;
  addrCache = null;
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

async function gatewayKeys(url: string, now: number, fetchImpl: typeof fetch): Promise<HqnPublicKey[]> {
  if (cache && cache.url === url && cache.until > now) return cache.keys;
  let keys: HqnPublicKey[] = [];
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (r.ok) keys = validKeys(await r.json());
  } catch {
    /* unreachable → none */
  }
  cache = { url, keys, until: now + (keys.length ? GOOD_FOR_MS : BAD_FOR_MS) };
  return keys;
}

/**
 * What the route answers. With `HQN_GATEWAY_KEYS_URL` set, the keys come from
 * the gateway (cached a minute; a failure is retried after ten seconds), so an
 * unreachable gateway is simply not advertised. Otherwise static config. A
 * gateway known by name only is looked up here, once for every client.
 */
export async function resolveTransportInfo(
  env: Env = process.env,
  opts: { now?: number; fetchImpl?: typeof fetch; lookup?: Lookup } = {},
): Promise<TransportInfo> {
  const ep = endpoint(env);
  if (!ep || env.HQN_ENABLED !== "1") return { hqn: null };
  const now = opts.now ?? Date.now();
  const url = (env.HQN_GATEWAY_KEYS_URL || "").trim();
  const keys = url ? await gatewayKeys(url, now, opts.fetchImpl ?? fetch) : staticKeys(env);
  if (!keys.length) return { hqn: null };
  const addrs = ep.addrs.length ? ep.addrs : await lookedUpAddrs(ep.host, now, opts.lookup ?? systemLookup);
  return { hqn: { enabled: true, ...ep, addrs, keys } };
}
