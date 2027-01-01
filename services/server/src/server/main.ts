import "../common/config";
import * as crypto from "node:crypto";
import * as http from "node:http";
import { startHealthMonitor } from "@hqchat/common/health-monitor";
import { logger } from "@hqchat/common/logger";
import { initObservability } from "@hqchat/common/observability";
import { listenOn, parseHosts } from "../common/listen";
import { createApiHandler } from "./api";
import { createAuthHandler, INTERNAL_MQTT_USER } from "./auth";
import { assertServerConfig } from "./config";
import { requestId } from "./http";
import { onlineWindow } from "./online";
import { startPushBridge } from "./push";
import { routeOf, Timings } from "./timings";
import { startWatch, watchStatus } from "./watch";

/**
 * The HQChat server: auth, the REST API, the push bridge and the broker watch
 * in one process, on one port.
 *
 *   GET  /health             { ok, version, broker: [unhealthy checks] }
 *   GET  /usage/online       the site's people-online count (online.ts)
 *   /auth/*, /mqtt/auth*     the auth service (src/server/auth.ts)
 *   everything else          the REST API (src/server/api.ts)
 *
 * The internal MQTT secret is generated at boot and shared only between the
 * auth hook and the push bridge in this process.
 */

const PORT = Number(process.env.PORT || 8090);
const VERSION = process.env.SERVER_VERSION || "dev";

/** Routes a request to /health, the auth service or the REST API. */
export function createServerHandler(parts: {
  auth: http.RequestListener;
  api: http.RequestListener;
  brokerProblems: () => string[];
  /** Where each request's duration is counted, when given. */
  timings?: Timings;
}): http.RequestListener {
  return (req, res) => {
    // Echoed on every response, so a user can quote it in a report.
    res.setHeader("x-request-id", requestId(req));
    const url = req.url || "";
    if (parts.timings) {
      const started = performance.now();
      const route = routeOf(req.method || "", url);
      // What the web host made of the edge's certificate, when it asks for one: absent or empty, it does not.
      const edge = req.headers["x-edge-cert"];
      const unverified = typeof edge === "string" && edge !== "" && edge !== "SUCCESS";
      // "close" comes whether the answer was sent whole or the caller left.
      res.once("close", () => parts.timings?.note(route, performance.now() - started, unverified));
    }
    if (req.method === "GET" && url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: VERSION, broker: parts.brokerProblems() }));
      return;
    }
    if (req.method === "GET" && url === "/usage/online") {
      // Public: the site's Worker shows it on its numbers page (src/server/online.ts).
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
      res.end(JSON.stringify(onlineWindow.feed(Date.now())));
      return;
    }
    if (url.startsWith("/auth/") || url.startsWith("/mqtt/auth")) return void parts.auth(req, res);
    return void parts.api(req, res);
  };
}

/** Writes the journal's line on request durations once a minute, when there were requests. */
export function reportTimings(timings: Timings, everyMs = 60_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    const line = timings.line();
    if (line) logger.info(line);
  }, everyMs);
  return timer.unref();
}

function main(): void {
  initObservability("server");
  assertServerConfig();

  const internalMqttSecret = crypto.randomBytes(32).toString("hex");
  const timings = new Timings();
  const handler = createServerHandler({
    auth: createAuthHandler({ internalMqttSecret }),
    api: createApiHandler(),
    brokerProblems: () => watchStatus().unhealthy,
    timings,
  });
  reportTimings(timings);

  listenOn(
    () => http.createServer(handler),
    PORT,
    parseHosts(process.env.LISTEN_HOST),
    (host) => logger.startup(`server ${VERSION} listening on ${host}:${PORT}`),
  );

  startPushBridge({
    brokerUrl: process.env.EMQX_INTERNAL_URL || "mqtt://127.0.0.1:1884",
    username: INTERNAL_MQTT_USER,
    secret: internalMqttSecret,
  });
  startWatch();
  startHealthMonitor();
}

if (require.main === module) main();
