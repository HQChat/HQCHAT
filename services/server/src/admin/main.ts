/**
 * hqcat-admin: the admin dashboard (app.ts), served on a unix socket only.
 *
 * The socket lives in the unit's RuntimeDirectory, mode 0700 and owned by the
 * unit's dynamic user, so on the app host no other service can open it; root
 * can, and the operator reaches it as root over SSH:
 *
 *   ssh -L 8082:/run/hqcat-admin/admin.sock root@<app host>   (scripts/dashboards.sh)
 *
 * Nothing listens on TCP, so there is no address to firewall and no port for
 * a compromised neighbour (the bot, the server) to reach.
 */

import "../common/config";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { startHealthMonitor } from "@hqchat/common/health-monitor";
import { logger } from "@hqchat/common/logger";
import { initObservability } from "@hqchat/common/observability";
import { DB } from "../server/db/api";
import { liveEnforcement } from "./actions";
import { createAdminHandler } from "./app";

const SOCKET = process.env.ADMIN_SOCKET || "/run/hqcat-admin/admin.sock";

function main(): void {
  initObservability("admin");
  if (!process.env.DATABASE_URL) {
    console.error("[admin] DATABASE_URL is not set");
    process.exit(1);
  }
  if (!path.isAbsolute(SOCKET)) {
    console.error(`[admin] ADMIN_SOCKET must be an absolute path, got "${SOCKET}"`);
    process.exit(1);
  }
  // A socket left by a crashed run would make listen fail with EADDRINUSE.
  fs.rmSync(SOCKET, { force: true });

  const server = http.createServer(createAdminHandler({ enforce: liveEnforcement }));
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.listen(SOCKET, () => {
    fs.chmodSync(SOCKET, 0o600);
    logger.info(`[admin] listening on ${SOCKET}`);
  });
  startHealthMonitor();

  const stop = () => {
    server.close(() => {
      void DB.disconnect().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main();
