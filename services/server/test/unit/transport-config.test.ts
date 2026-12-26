// GET /auth/transport (src/server/transport-config.ts): the raw-TCP transport's
// endpoint, its pinned keys, and the switch that turns it on.
//
// Two properties matter most. It is OPT-IN — nothing is advertised without
// HQN_ENABLED=1, whatever else is configured. And any missing, malformed or
// unreachable setting yields "no hqn" (clients stay on WSS), never an error
// that breaks sign-in.
//
// The answer also carries the gateway's addresses, so that a client dials the
// gateway without ever asking the network for its name.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { createAuthHandler } from "../../src/server/auth";
import {
  __resetGatewayKeyCache,
  resolverLookup,
  resolveTransportInfo,
  transportInfo,
} from "../../src/server/transport-config";

const key = (keyId = 1) => ({
  keyId,
  x25519: crypto.randomBytes(32).toString("base64"),
  hqc: crypto.randomBytes(7237).toString("base64"),
});

function keysFile(body: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqn-pub-"));
  const f = path.join(dir, "pub.json");
  fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
  return f;
}

const EP = { HQN_PUBLIC_HOST: "mqtt.example.org", HQN_PUBLIC_PORT: "443" };

beforeEach(() => __resetGatewayKeyCache());

/** A name lookup that answers `reply()` and counts how often it was asked. */
function fakeLookup(reply: () => string[] | Error, asked: string[] = []): (host: string) => Promise<string[]> {
  return async (host) => {
    asked.push(host);
    const r = reply();
    if (r instanceof Error) throw r;
    return r;
  };
}
const nowhere = fakeLookup(() => []);

test("it is opt-in: a complete config advertises nothing without HQN_ENABLED=1", () => {
  const k = key();
  const env = { ...EP, NOISE_PUBLIC_KEYS: JSON.stringify({ keys: [k] }) };
  for (const off of [undefined, "", "0", "true", "yes", " 1"]) {
    assert.deepEqual(transportInfo({ ...env, HQN_ENABLED: off }), { hqn: null }, `HQN_ENABLED=${JSON.stringify(off)}`);
  }
  assert.deepEqual(transportInfo({ ...env, HQN_ENABLED: "1" }), {
    hqn: { enabled: true, host: "mqtt.example.org", addrs: [], port: 443, keys: [k] },
  });
});

test("keys from a file work the same as inline", () => {
  const k = key();
  const info = transportInfo({ ...EP, HQN_ENABLED: "1", NOISE_PUBLIC_KEYS_FILE: keysFile({ keys: [k] }) });
  assert.deepEqual(info.hqn?.keys, [k]);
});

test("anything missing or malformed means no hqn, never a throw", () => {
  const good = keysFile({ keys: [key()] });
  const on = { HQN_ENABLED: "1" };
  for (const env of [
    { ...on },
    { ...on, ...EP },
    { ...on, HQN_PUBLIC_HOST: "h", NOISE_PUBLIC_KEYS_FILE: good },
    { ...on, HQN_PUBLIC_HOST: "h", HQN_PUBLIC_PORT: "0", NOISE_PUBLIC_KEYS_FILE: good },
    { ...on, HQN_PUBLIC_HOST: "h", HQN_PUBLIC_PORT: "70000", NOISE_PUBLIC_KEYS_FILE: good },
    { ...on, HQN_PUBLIC_HOST: "h/evil", HQN_PUBLIC_PORT: "443", NOISE_PUBLIC_KEYS_FILE: good },
    { ...on, ...EP, NOISE_PUBLIC_KEYS_FILE: "/nonexistent" },
    { ...on, ...EP, NOISE_PUBLIC_KEYS_FILE: keysFile("not json") },
    { ...on, ...EP, NOISE_PUBLIC_KEYS: "{" },
    { ...on, ...EP, NOISE_PUBLIC_KEYS: JSON.stringify({ keys: [{ ...key(), hqc: "short" }] }) },
    { ...on, ...EP, NOISE_PUBLIC_KEYS: JSON.stringify({ keys: [{ ...key(), keyId: 300 }] }) },
  ]) {
    assert.deepEqual(transportInfo(env as NodeJS.ProcessEnv), { hqn: null }, JSON.stringify(Object.keys(env)));
  }
});

// --- keys straight from the gateway ---------------------------------------------

function fakeFetch(reply: () => unknown, calls: { n: number }): typeof fetch {
  return (async () => {
    calls.n++;
    const body = reply();
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

test("with a gateway URL, the gateway's own keys are advertised — and cached", async () => {
  const k = key();
  const calls = { n: 0 };
  const env = {
    ...EP,
    HQN_ENABLED: "1",
    HQN_GATEWAY_KEYS_URL: "http://noise-gw:8081/keys",
    NOISE_PUBLIC_KEYS: JSON.stringify({ keys: [key(9)] }),
  };
  const f = fakeFetch(() => ({ keys: [k] }), calls);
  const a = await resolveTransportInfo(env, { now: 1_000, fetchImpl: f, lookup: nowhere });
  assert.deepEqual(a.hqn?.keys, [k], "the gateway's keys win over static ones");
  await resolveTransportInfo(env, { now: 30_000, fetchImpl: f, lookup: nowhere });
  assert.equal(calls.n, 1, "cached for a minute");
  await resolveTransportInfo(env, { now: 62_000, fetchImpl: f, lookup: nowhere });
  assert.equal(calls.n, 2, "then asked again");
});

test("an unreachable or broken gateway is not advertised, and is retried soon", async () => {
  const calls = { n: 0 };
  const env = { ...EP, HQN_ENABLED: "1", HQN_GATEWAY_KEYS_URL: "http://noise-gw:8081/keys" };
  const down = fakeFetch(() => new Error("ECONNREFUSED"), calls);
  assert.deepEqual(await resolveTransportInfo(env, { now: 0, fetchImpl: down, lookup: nowhere }), { hqn: null });
  assert.deepEqual(await resolveTransportInfo(env, { now: 5_000, fetchImpl: down, lookup: nowhere }), { hqn: null });
  assert.equal(calls.n, 1, "a failure is cached briefly, not hammered");
  const k = key();
  const up = fakeFetch(() => ({ keys: [k] }), calls);
  assert.deepEqual(
    (await resolveTransportInfo(env, { now: 11_000, fetchImpl: up, lookup: nowhere })).hqn?.keys,
    [k],
    "and a recovered gateway is advertised within seconds",
  );
  __resetGatewayKeyCache();
  const junk = fakeFetch(() => ({ keys: [{ keyId: 1, x25519: "AA", hqc: "AA" }] }), calls);
  assert.deepEqual(await resolveTransportInfo(env, { now: 0, fetchImpl: junk, lookup: nowhere }), { hqn: null });
});

test("without HQN_ENABLED=1 the gateway is not even asked", async () => {
  const calls = { n: 0 };
  const r = await resolveTransportInfo(
    { ...EP, HQN_GATEWAY_KEYS_URL: "http://noise-gw:8081/keys" },
    { fetchImpl: fakeFetch(() => ({ keys: [key()] }), calls) },
  );
  assert.deepEqual(r, { hqn: null });
  assert.equal(calls.n, 0);
});

// --- the gateway's addresses ----------------------------------------------------

const withKeys = () => ({ HQN_ENABLED: "1", NOISE_PUBLIC_KEYS: JSON.stringify({ keys: [key()] }) });

test("addresses set by hand are served in order, and the name is not looked up", async () => {
  const asked: string[] = [];
  const env = {
    ...EP,
    ...withKeys(),
    HQN_PUBLIC_ADDRS: " 203.0.113.7, 2001:db8::7 ,, not-an-address,203.0.113.7:443 ",
  };
  assert.deepEqual(transportInfo(env).hqn?.addrs, ["203.0.113.7", "2001:db8::7"]);
  const r = await resolveTransportInfo(env, { lookup: fakeLookup(() => ["198.51.100.1"], asked) });
  assert.deepEqual(r.hqn?.addrs, ["203.0.113.7", "2001:db8::7"]);
  assert.deepEqual(asked, []);
});

test("at most four addresses are served", () => {
  const env = { ...EP, ...withKeys(), HQN_PUBLIC_ADDRS: [1, 2, 3, 4, 5, 6].map((n) => `203.0.113.${n}`).join(",") };
  assert.deepEqual(transportInfo(env).hqn?.addrs, ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4"]);
});

test("a public host that is an address already is its own address", async () => {
  const asked: string[] = [];
  const env = { ...withKeys(), HQN_PUBLIC_HOST: "127.0.0.1", HQN_PUBLIC_PORT: "8883" };
  assert.deepEqual(transportInfo(env).hqn?.addrs, ["127.0.0.1"]);
  const r = await resolveTransportInfo(env, { lookup: fakeLookup(() => ["198.51.100.1"], asked) });
  assert.deepEqual(r.hqn?.addrs, ["127.0.0.1"]);
  assert.deepEqual(asked, []);
});

test("a named gateway is looked up by the server, so the client does not have to", async () => {
  const asked: string[] = [];
  const env = { ...EP, ...withKeys() };
  assert.deepEqual(transportInfo(env).hqn?.addrs, [], "static configuration alone knows no address");
  const lookup = fakeLookup(() => ["203.0.113.7", "2001:db8::7"], asked);
  const r = await resolveTransportInfo(env, { now: 0, lookup });
  assert.deepEqual(r.hqn?.addrs, ["203.0.113.7", "2001:db8::7"]);
  assert.equal(r.hqn?.host, "mqtt.example.org", "the name is still served, for a client that knows no better");
  await resolveTransportInfo(env, { now: 4 * 60_000, lookup });
  assert.deepEqual(asked, ["mqtt.example.org"], "kept for five minutes");
  await resolveTransportInfo(env, { now: 5 * 60_000 + 1, lookup });
  assert.equal(asked.length, 2, "then looked up again");
});

test("a lookup that fails serves no address, never an error, and is tried again soon", async () => {
  const asked: string[] = [];
  const env = { ...EP, ...withKeys() };
  const down = fakeLookup(() => new Error("ESERVFAIL"), asked);
  const a = await resolveTransportInfo(env, { now: 0, lookup: down });
  assert.deepEqual(a.hqn?.addrs, [], "the gateway is still advertised, by name");
  await resolveTransportInfo(env, { now: 20_000, lookup: down });
  assert.equal(asked.length, 1, "a failure is kept briefly, not hammered");
  const up = fakeLookup(() => ["203.0.113.7"], asked);
  assert.deepEqual((await resolveTransportInfo(env, { now: 31_000, lookup: up })).hqn?.addrs, ["203.0.113.7"]);
});

test("a looked-up address no client could reach is not served", async () => {
  const env = { ...EP, ...withKeys() };
  const inside = ["10.110.0.3", "127.0.0.1", "192.168.1.9", "172.16.4.4", "169.254.1.1", "100.64.0.9", "0.0.0.0"];
  const inside6 = ["::1", "fe80::1", "fd00::7", "::ffff:10.0.0.1", "::"];
  const lookup = fakeLookup(() => [...inside, "junk", "203.0.113.7", ...inside6, "2001:db8::7"]);
  const r = await resolveTransportInfo(env, { now: 0, lookup });
  assert.deepEqual(r.hqn?.addrs, ["203.0.113.7", "2001:db8::7"]);
});

// --- the gateway inside a WebSocket ---------------------------------------------

test("the gateway's WebSocket path is offered only when one is set", async () => {
  const env = { ...EP, ...withKeys() };
  assert.equal("ws" in (transportInfo(env).hqn ?? {}), false);
  assert.equal(transportInfo({ ...env, HQN_WS_PATH: "/hqn" }).hqn?.ws, "/hqn");
  const r = await resolveTransportInfo({ ...env, HQN_WS_PATH: " /hqn " }, { lookup: nowhere });
  assert.equal(r.hqn?.ws, "/hqn");
});

test("what is not a path of this domain is not offered as the gateway's WebSocket", () => {
  const env = { ...EP, ...withKeys() };
  for (const bad of [
    "hqn",
    "//evil.example/hqn",
    "https://evil.example/hqn",
    "/hqn?x=1",
    "/hqn/../mqtt",
    "/mqtt",
    "/",
  ]) {
    assert.equal("ws" in (transportInfo({ ...env, HQN_WS_PATH: bad }).hqn ?? {}), false, bad);
  }
  assert.equal("ws" in (transportInfo({ ...env, HQN_WS_PATH: `/${"a".repeat(80)}` }).hqn ?? {}), false, "too long");
});

test("GET /auth/transport answers without a session", async () => {
  const server = http.createServer(createAuthHandler());
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/auth/transport`);
    assert.equal(r.status, 200);
    assert.ok("hqn" in (await r.json()));
  } finally {
    server.close();
  }
});

/**
 * A name server on loopback that knows one name: it answers with the
 * records given for each family, "no such name" when there are none at all.
 */
async function nameServer(records: { a?: string; aaaa?: string }): Promise<{ at: string; close: () => void }> {
  const A = 1;
  const AAAA = 28;
  const socket = dgram.createSocket("udp4");
  socket.on("message", (query, from) => {
    const end = query.indexOf(0, 12) + 5;
    const type = query.readUInt16BE(end - 4);
    const data =
      type === A && records.a
        ? Buffer.from(records.a.split(".").map(Number))
        : type === AAAA && records.aaaa
          ? Buffer.from(records.aaaa.replace(/:/g, ""), "hex")
          : null;
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(records.a || records.aaaa ? 0x8180 : 0x8183, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(data ? 1 : 0, 6);
    const answer = data
      ? Buffer.concat([Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 60, 0, data.length]), data])
      : Buffer.alloc(0);
    socket.send(Buffer.concat([header, query.subarray(12, end), answer]), from.port, from.address);
  });
  await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
  return { at: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}

test("the resolver's lookup gives both families, IPv4 first, and leaves out the one with no record", async () => {
  const both = await nameServer({ a: "203.0.113.7", aaaa: "2001:0db8:0000:0000:0000:0000:0000:0007" });
  const v4 = await nameServer({ a: "203.0.113.8" });
  const v6 = await nameServer({ aaaa: "2001:0db8:0000:0000:0000:0000:0000:0009" });
  try {
    assert.deepEqual(await resolverLookup([both.at])("mqtt.example.test"), ["203.0.113.7", "2001:db8::7"]);
    assert.deepEqual(await resolverLookup([v4.at])("mqtt.example.test"), ["203.0.113.8"]);
    assert.deepEqual(await resolverLookup([v6.at])("mqtt.example.test"), ["2001:db8::9"]);
  } finally {
    for (const s of [both, v4, v6]) s.close();
  }
});

test("a name no resolver knows is an error, which the route turns into no addresses", async () => {
  const none = await nameServer({});
  try {
    const lookup = resolverLookup([none.at]);
    await assert.rejects(lookup("mqtt.example.test"));
    const env = { ...EP, ...withKeys() };
    const info = await resolveTransportInfo(env, { now: 1, lookup });
    assert.deepEqual(info.hqn?.addrs, []);
  } finally {
    none.close();
  }
});
