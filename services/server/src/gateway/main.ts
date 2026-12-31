/**
 * noise-gw entrypoint: hqn/1 in front of EMQX's internal plain-TCP listener.
 * See gateway.ts for the threat model; the protocol is the core's
 * (core/hqchat-protocol/src/noise.rs).
 *
 *   NOISE_GW_PORT         client listen port                     (8443)
 *   NOISE_GW_HOST         client listen address           (every interface)
 *   NOISE_GW_HEALTH_PORT  /health and /keys                      (8081)
 *   NOISE_GW_HEALTH_HOST  comma-separated addresses for it  (every interface)
 *   NOISE_GW_WS_PORT      hqn/1 inside a WebSocket (ws-listener.ts)  (unset: off)
 *   NOISE_GW_WS_HOST      comma-separated addresses for it, private ones
 *                         only: the web server is its one client  (127.0.0.1)
 *   NOISE_GW_WS_PATH      the path that is upgraded                 (/hqn)
 *   NOISE_GW_HIDE_PORT    the hide carrier, hqh/1 (hide.ts)        (unset: off)
 *   NOISE_GW_HIDE_HOST    its one address, a private one: the web server
 *                         is its one client                    (127.0.0.1)
 *   NOISE_GW_HIDE_PATH    the path whose POST bodies it reads   (required
 *                         with the port; a plain path of its own)
 *   NOISE_GW_HIDE_MEDIA_BASE  the media domain's origin, https://host: the
 *                         carrier then sends and fetches its clients'
 *                         files there          (unset: it carries none)
 *   NOISE_KEYS_FILE       secret seeds, see keys.ts              (required)
 *   EMQX_TCP_HOST/PORT    the broker's internal TCP listener  (127.0.0.1:1883)
 *   NOISE_GW_WORKERS      decapsulations at once        (cpus - 1, at least 1;
 *                         UV_THREADPOOL_SIZE bounds how many run in parallel)
 *   NOISE_GW_QUEUE        decapsulations allowed to wait            (64)
 */

import "../common/config";
import * as http from "node:http";
import * as os from "node:os";
import { startHealthMonitor } from "@hqchat/common/health-monitor";
import { logger } from "@hqchat/common/logger";
import { initObservability } from "@hqchat/common/observability";
import { listenOn, parseHosts } from "../common/listen";
import { DecapPool } from "./decap-pool";
import { createGateway } from "./gateway";
import { createHideListener } from "./hide";
import { gatewayInfoHandler, hideDescription, hideListenerFromEnv, hideMediaBaseFromEnv } from "./hide-config";
import { loadServerKeys, readKeySeeds } from "./keys";
import { createWebSocketListener } from "./ws-listener";

if (require.main === module) {
  initObservability("noise-gw");
  const port = Number(process.env.NOISE_GW_PORT || 8443);
  const healthPort = Number(process.env.NOISE_GW_HEALTH_PORT || process.env.PORT || 8081);
  const keysFile = process.env.NOISE_KEYS_FILE;
  if (!keysFile) throw new Error("NOISE_KEYS_FILE is required");
  const seeds = readKeySeeds(keysFile);
  const keys = loadServerKeys(seeds);
  const pool = new DecapPool(
    keys,
    Number(process.env.NOISE_GW_WORKERS || Math.max(1, os.cpus().length - 1)),
    Number(process.env.NOISE_GW_QUEUE || 64),
  );

  const upstream = { host: process.env.EMQX_TCP_HOST || "127.0.0.1", port: Number(process.env.EMQX_TCP_PORT || 1883) };
  const { server, accept, stats } = createGateway({
    keys,
    decapsulate: (keyId, ct) => pool.decapsulate(keyId, ct),
    upstream,
    onEvent: (e) => {
      // Refusals are routine on a public listener: counted, never logged as errors.
      if (e.t === "established")
        logger.debug(`[noise-gw] ${e.clientId?.slice(0, 12) ?? "?"}… from ${e.ip} in ${e.handshakeMs}ms`);
    },
  });
  const host = process.env.NOISE_GW_HOST || undefined;
  server.listen(port, host, () => {
    logger.startup(
      `🔒 noise-gw on ${host ?? "*"}:${port} — keys ${[...keys.keys()].join(",")}, ${pool.size} decap workers`,
    );
  });

  // The same front door inside a WebSocket, for the web server to proxy to.
  const wsPort = Number(process.env.NOISE_GW_WS_PORT || 0);
  if (wsPort) {
    const path = process.env.NOISE_GW_WS_PATH || "/hqn";
    listenOn(
      () => createWebSocketListener({ path, accept }),
      wsPort,
      parseHosts(process.env.NOISE_GW_WS_HOST || "127.0.0.1"),
      (at) => logger.startup(`🔒 noise-gw WebSocket on ${at}:${wsPort}${path}`),
    );
  }

  // The same MQTT stream across the bodies of POST requests, for the web
  // server to hand over. One session table, so one address.
  const hideAt = hideListenerFromEnv(process.env);
  // Its clients' files go through it too, when it is told the media domain.
  const mediaBase = hideMediaBaseFromEnv(process.env);
  const hide = hideAt
    ? createHideListener({
        path: hideAt.path,
        ...(mediaBase ? { mediaBase } : {}),
        keys,
        decapsulate: (keyId, ct) => pool.decapsulate(keyId, ct),
        upstream,
        onEvent: (e) => {
          if (e.t === "established")
            logger.debug(`[noise-gw] hide ${e.clientId?.slice(0, 12) ?? "?"}… from ${e.ip} in ${e.handshakeMs}ms`);
        },
      })
    : null;
  if (hide && hideAt) {
    hide.server.listen(hideAt.port, hideAt.host, () =>
      logger.startup(
        `🔒 noise-gw hide carrier on ${hideAt.host}:${hideAt.port}${hideAt.path}, files ${mediaBase ? `by ${mediaBase}` : "not carried"}`,
      ),
    );
  }

  // /health and /keys: loopback and the WireGuard address, never the public one.
  const info = gatewayInfoHandler({
    keys,
    health: () => ({ ...stats(), decapQueued: pool.queued }),
    ...(hide && hideAt
      ? { hide: { description: hideDescription(hideAt.path, {}, mediaBase !== null), stats: hide.stats } }
      : {}),
  });
  listenOn(() => http.createServer(info), healthPort, parseHosts(process.env.NOISE_GW_HEALTH_HOST));

  startHealthMonitor();
}
