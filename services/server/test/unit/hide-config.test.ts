// How noise-gw's process turns the hide carrier on (gateway/hide-config.ts):
// where it listens, what it says of it to the server that describes it to
// clients, and the private page that says so.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { core } from "@hqchat/common/core";
import { DEFAULT_HIDE_LIMITS } from "../../src/gateway/hide";
import {
  gatewayInfoHandler,
  hideDescription,
  hideListenerFromEnv,
  hideMediaBaseFromEnv,
} from "../../src/gateway/hide-config";
import { publicKeys } from "../../src/gateway/keys";
import { __resetGatewayKeyCache, resolveTransportInfo, validHide } from "../../src/server/transport-config";

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

test("the carrier is off until a port is set, and then needs a path of its own", () => {
  assert.equal(hideListenerFromEnv({}), null);
  assert.equal(hideListenerFromEnv({ NOISE_GW_HIDE_PORT: "", NOISE_GW_HIDE_PATH: "/sync" }), null);
  assert.equal(hideListenerFromEnv({ NOISE_GW_HIDE_PORT: "0", NOISE_GW_HIDE_PATH: "/sync" }), null);
  assert.deepEqual(hideListenerFromEnv({ NOISE_GW_HIDE_PORT: "8085", NOISE_GW_HIDE_PATH: "/sync" }), {
    port: 8085,
    host: "127.0.0.1",
    path: "/sync",
  });
  assert.deepEqual(
    hideListenerFromEnv({
      NOISE_GW_HIDE_PORT: "8085",
      NOISE_GW_HIDE_HOST: " 10.200.0.2 ",
      NOISE_GW_HIDE_PATH: "/v1/feed",
    }),
    { port: 8085, host: "10.200.0.2", path: "/v1/feed" },
  );
});

test("a carrier that is switched on wrongly stops the process, loudly", () => {
  const on = { NOISE_GW_HIDE_PORT: "8085" };
  for (const path of [undefined, "", "sync", "/sync?x=1", "/a/../b", "/mqtt", `/${"a".repeat(80)}`]) {
    assert.throws(() => hideListenerFromEnv({ ...on, NOISE_GW_HIDE_PATH: path }), /NOISE_GW_HIDE_PATH/, String(path));
  }
  // The gateway's own WebSocket path, the default one or the one set.
  assert.throws(() => hideListenerFromEnv({ ...on, NOISE_GW_HIDE_PATH: "/hqn" }), /NOISE_GW_HIDE_PATH/);
  assert.throws(
    () => hideListenerFromEnv({ ...on, NOISE_GW_HIDE_PATH: "/sealed", NOISE_GW_WS_PATH: "/sealed" }),
    /NOISE_GW_HIDE_PATH/,
  );
  for (const port of ["http", "-1", "65536", "80.5"]) {
    assert.throws(
      () => hideListenerFromEnv({ NOISE_GW_HIDE_PORT: port, NOISE_GW_HIDE_PATH: "/sync" }),
      /NOISE_GW_HIDE_PORT/,
      port,
    );
  }
});

test("the description gives the bounds the gateway holds a session to", () => {
  assert.deepEqual(hideDescription("/sync"), {
    path: "/sync",
    idle: DEFAULT_HIDE_LIMITS.idleMs / 1000,
    window: DEFAULT_HIDE_LIMITS.windowBytes,
    hold: DEFAULT_HIDE_LIMITS.maxHoldSeconds,
    body: DEFAULT_HIDE_LIMITS.bodyBytes,
  });
  assert.deepEqual(
    hideDescription("/sync", { idleMs: 90_500, windowBytes: 4096, maxHoldSeconds: 5, bodyBytes: 32_768 }),
    {
      path: "/sync",
      idle: 90,
      window: 4096,
      hold: 5,
      body: 32_768,
    },
  );
});

test("the carrier carries files when it is told the media domain's origin, and only an origin", () => {
  assert.equal(hideMediaBaseFromEnv({}), null);
  assert.equal(hideMediaBaseFromEnv({ NOISE_GW_HIDE_MEDIA_BASE: " " }), null);
  assert.equal(hideMediaBaseFromEnv({ NOISE_GW_HIDE_MEDIA_BASE: "https://media.example" }), "https://media.example");
  for (const base of [
    "http://media.example",
    "https://media.example/",
    "https://media.example/up",
    "https://user@media.example",
    "media.example",
    "https://",
  ]) {
    assert.throws(() => hideMediaBaseFromEnv({ NOISE_GW_HIDE_MEDIA_BASE: base }), /NOISE_GW_HIDE_MEDIA_BASE/, base);
  }
  assert.equal(hideDescription("/sync", {}, true).files, true);
  assert.equal("files" in hideDescription("/sync", {}, false), false);
});

async function page(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const KEYS = new Map([
  [3, new core.GatewayKeyPair({ keyId: 3, x25519: crypto.randomBytes(32), hqcSeed: crypto.randomBytes(32) })],
]);

test("the private page gives health and keys, and the carrier's description when it runs", async () => {
  const hide = hideDescription("/sync");
  const at = await page(
    gatewayInfoHandler({
      keys: KEYS,
      health: () => ({ connections: 2, decapQueued: 0 }),
      hide: {
        description: hide,
        stats: () => ({ sessions: 1, halfOpen: 0, held: 1, leaving: 2, filesBytes: 0, refused: { opening: 4 } }),
      },
    }),
  );
  const health = await (await fetch(`${at}/health`)).json();
  assert.deepEqual(health, {
    ok: true,
    service: "noise-gw",
    connections: 2,
    decapQueued: 0,
    hide: { sessions: 1, halfOpen: 0, held: 1, leaving: 2, filesBytes: 0, refused: { opening: 4 } },
  });
  const keys = await (await fetch(`${at}/keys`)).json();
  assert.deepEqual(keys, { keys: publicKeys(KEYS), hide });
  assert.equal((await fetch(`${at}/anything`)).status, 404);

  // The server passes on exactly what this page says.
  __resetGatewayKeyCache();
  const env = {
    HQN_ENABLED: "1",
    HIDE_ENABLED: "1",
    HQN_PUBLIC_HOST: "192.0.2.7",
    HQN_PUBLIC_PORT: "443",
    HQN_GATEWAY_KEYS_URL: `${at}/keys`,
  };
  const described = await resolveTransportInfo(env);
  assert.deepEqual(described.hide, hide);
  assert.deepEqual(validHide(keys, []), hide);
  // A gateway that carries files says so, and the server passes that on;
  // anything but `true` there is not said.
  const filed = { hide: hideDescription("/sync", {}, true) };
  assert.deepEqual(validHide(filed, []), { ...hide, files: true });
  assert.deepEqual(validHide({ hide: { ...hide, files: "yes" } }, []), hide);
});

test("a gateway with no carrier says nothing of one", async () => {
  const at = await page(gatewayInfoHandler({ keys: KEYS, health: () => ({ connections: 0 }) }));
  assert.deepEqual(await (await fetch(`${at}/health`)).json(), { ok: true, service: "noise-gw", connections: 0 });
  assert.deepEqual(await (await fetch(`${at}/keys`)).json(), { keys: publicKeys(KEYS) });
});
