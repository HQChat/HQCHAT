/**
 * How noise-gw's process turns the hide carrier on (hide.ts), and what it
 * says of it on its private page: the server reads the description there
 * and passes it on in `GET /auth/transport`, so the bounds a client is told
 * are the ones this gateway holds a session to.
 */

import type * as http from "node:http";
import type { GatewayKeyPair } from "@hqchat/common/core";
import { isPlainPath } from "../common/plain-path";
import { DEFAULT_HIDE_LIMITS, type HideLimits, type HideStats } from "./hide";
import { publicKeys } from "./keys";

type Env = NodeJS.ProcessEnv;

/**
 * Where the carrier listens, or null when it is off (no port set). A port
 * with no path of its own is a mistake in the deployment, and stops the
 * process: a carrier on the wrong path would answer what it must not.
 */
export function hideListenerFromEnv(env: Env): { port: number; host: string; path: string } | null {
  const set = (env.NOISE_GW_HIDE_PORT || "").trim();
  if (!set || set === "0") return null;
  const port = Number(set);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("NOISE_GW_HIDE_PORT is not a port");
  const path = (env.NOISE_GW_HIDE_PATH || "").trim();
  const taken = ["/mqtt", env.NOISE_GW_WS_PATH || "/hqn"];
  if (!isPlainPath(path) || taken.includes(path))
    throw new Error("NOISE_GW_HIDE_PATH must be a plain path that nothing else answers");
  return { port, host: (env.NOISE_GW_HIDE_HOST || "").trim() || "127.0.0.1", path };
}

/**
 * The media domain's origin, where the carrier sends and fetches its
 * clients' files, or null when it carries none (nothing set). Anything but
 * a bare `https://host` stops the process: a file's URL is held to start
 * with it, so a path or a plain-text scheme here would widen what the
 * gateway can be made to request.
 */
export function hideMediaBaseFromEnv(env: Env): string | null {
  const set = (env.NOISE_GW_HIDE_MEDIA_BASE || "").trim();
  if (!set) return null;
  let url: URL | null = null;
  try {
    url = new URL(set);
  } catch {}
  if (url?.protocol !== "https:" || url.origin !== set)
    throw new Error("NOISE_GW_HIDE_MEDIA_BASE must be an origin: https://host, nothing after it");
  return set;
}

/**
 * The carrier as `GET /auth/transport` describes it: its path, a session's
 * bounds, and whether it carries files.
 */
export function hideDescription(path: string, limits: Partial<HideLimits> = {}, files = false) {
  const l = { ...DEFAULT_HIDE_LIMITS, ...limits };
  return {
    path,
    idle: Math.floor(l.idleMs / 1000),
    window: l.windowBytes,
    hold: l.maxHoldSeconds,
    body: l.bodyBytes,
    ...(files ? { files: true } : {}),
  };
}

export interface GatewayInfo {
  keys: Map<number, GatewayKeyPair>;
  /** Counters for `/health`. */
  health: () => Record<string, unknown>;
  /** The hide carrier, when it runs. */
  hide?: { description: ReturnType<typeof hideDescription>; stats: () => HideStats };
}

/**
 * The gateway's private page, for loopback and the WireGuard address:
 * `/health` for the monitors, `/keys` for the server, which reads there the
 * public keys to advertise and the carrier's description.
 */
export function gatewayInfoHandler(info: GatewayInfo): http.RequestListener {
  const json = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  return (req, res) => {
    if (req.url === "/health") {
      const hide = info.hide ? { hide: info.hide.stats() } : {};
      return json(res, { ok: true, service: "noise-gw", ...info.health(), ...hide });
    }
    if (req.url === "/keys") {
      const hide = info.hide ? { hide: info.hide.description } : {};
      return json(res, { keys: publicKeys(info.keys), ...hide });
    }
    res.writeHead(404).end();
  };
}
