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
  validProfile,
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

// --- the hide carrier -------------------------------------------------------------

const HIDE = { path: "/sync", idle: 300, window: 262_144, hold: 60, body: 262_144 };
const hideEnv = {
  ...EP,
  HQN_ENABLED: "1",
  HIDE_ENABLED: "1",
  HQN_GATEWAY_KEYS_URL: "http://noise-gw:8081/keys",
};

test("the hide carrier is described as the gateway describes it, and only when switched on", async () => {
  const k = key();
  const calls = { n: 0 };
  const f = fakeFetch(() => ({ keys: [k], hide: HIDE }), calls);
  const a = await resolveTransportInfo(hideEnv, { now: 1_000, fetchImpl: f, lookup: nowhere });
  assert.deepEqual(a.hide, HIDE);
  assert.deepEqual(a.hqn?.keys, [k], "beside the keys it is opened with");
  await resolveTransportInfo(hideEnv, { now: 30_000, fetchImpl: f, lookup: nowhere });
  assert.equal(calls.n, 1, "one question to the gateway answers both");
  for (const off of [undefined, "", "0", "true", " 1"]) {
    const r = await resolveTransportInfo(
      { ...hideEnv, HIDE_ENABLED: off },
      { now: 2_000, fetchImpl: f, lookup: nowhere },
    );
    assert.equal("hide" in r, false, `HIDE_ENABLED=${JSON.stringify(off)}`);
    assert.deepEqual(r.hqn?.keys, [k], "hqn/1 is advertised all the same");
  }
});

test("a gateway that runs no carrier describes none, and the answer is the one it always was", async () => {
  const k = key();
  const f = fakeFetch(() => ({ keys: [k] }), { n: 0 });
  const r = await resolveTransportInfo(hideEnv, { now: 0, fetchImpl: f, lookup: nowhere });
  assert.deepEqual(r, { hqn: { enabled: true, host: "mqtt.example.org", addrs: [], port: 443, keys: [k] } });
});

test("what is not a description of the carrier is not passed on", async () => {
  const k = key();
  const bad: unknown[] = [
    null,
    "on",
    [],
    { ...HIDE, path: undefined },
    { ...HIDE, path: 7 },
    { ...HIDE, path: "sync" },
    { ...HIDE, path: "/sync?x=1" },
    { ...HIDE, path: "//other.example/sync" },
    { ...HIDE, path: "/a/../b" },
    { ...HIDE, path: "/mqtt" },
    { ...HIDE, path: "/hqn" },
    { ...HIDE, path: `/${"a".repeat(80)}` },
    { ...HIDE, idle: 0 },
    { ...HIDE, idle: 3601 },
    { ...HIDE, idle: "300" },
    { ...HIDE, hold: -1 },
    { ...HIDE, hold: 61 },
    { ...HIDE, hold: 1.5 },
    { ...HIDE, window: 0 },
    { ...HIDE, window: 1024 * 1024 + 1 },
    { ...HIDE, body: 16 * 1024 - 1 },
    { ...HIDE, body: 1024 * 1024 + 1 },
    { ...HIDE, body: undefined },
  ];
  for (const hide of bad) {
    __resetGatewayKeyCache();
    const f = fakeFetch(() => ({ keys: [k], hide }), { n: 0 });
    const r = await resolveTransportInfo(
      { ...hideEnv, HQN_WS_PATH: "/hqn" },
      { now: 0, fetchImpl: f, lookup: nowhere },
    );
    assert.equal("hide" in r, false, JSON.stringify(hide));
    assert.deepEqual(r.hqn?.keys, [k], "hqn/1 does not suffer from it");
  }
  // The bounds themselves are in: the smallest and the largest description.
  for (const hide of [
    { path: "/a", idle: 1, window: 1, hold: 0, body: 16 * 1024 },
    { path: "/v1/feed_items", idle: 3600, window: 1024 * 1024, hold: 60, body: 1024 * 1024 },
  ]) {
    __resetGatewayKeyCache();
    const f = fakeFetch(() => ({ keys: [k], hide: { ...hide, more: "ignored" } }), { n: 0 });
    const r = await resolveTransportInfo(hideEnv, { now: 0, fetchImpl: f, lookup: nowhere });
    assert.deepEqual(r.hide, hide, "and nothing the gateway added is passed on");
  }
});

test("no carrier without the gateway to describe it: static keys describe none", async () => {
  const env = { ...EP, HQN_ENABLED: "1", HIDE_ENABLED: "1", NOISE_PUBLIC_KEYS: JSON.stringify({ keys: [key()] }) };
  assert.equal("hide" in transportInfo(env), false);
  assert.equal("hide" in (await resolveTransportInfo(env, { lookup: nowhere })), false);
});

test("a gateway that cannot be reached describes no carrier either, and hqn/1's switch rules both", async () => {
  const calls = { n: 0 };
  const down = fakeFetch(() => new Error("ECONNREFUSED"), calls);
  assert.deepEqual(await resolveTransportInfo(hideEnv, { now: 0, fetchImpl: down, lookup: nowhere }), { hqn: null });
  __resetGatewayKeyCache();
  const up = fakeFetch(() => ({ keys: [key()], hide: HIDE }), calls);
  const off = await resolveTransportInfo({ ...hideEnv, HQN_ENABLED: "0" }, { now: 0, fetchImpl: up, lookup: nowhere });
  assert.deepEqual(off, { hqn: null }, "the carrier is opened with hqn/1's keys");
});

// --- the profile of hide mode ---------------------------------------------------

const KEPT_PROFILE = path.join(__dirname, "../../../../core/hqchat-engine/profiles/feed-site.json");
const nine = (v: number) => Array.from({ length: 9 }, () => v);
const kind = () => ({ requests: nine(2), up: nine(2048), down: nine(4096), lasts: nine(300) });
const profile = () => ({
  v: 1 as const,
  deadline: 3000,
  open: kind(),
  scroll: kind(),
  fetch: kind(),
  post: kind(),
  pause: nine(5000),
  rest: nine(15_000),
  more: nine(500),
  dwell: nine(60_000),
  pace: nine(100),
  weight: nine(100),
});

function profileFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-profile-"));
  const file = path.join(dir, "profile.json");
  fs.writeFileSync(file, content);
  return file;
}

const describing = () => fakeFetch(() => ({ keys: [key()], hide: HIDE }), { n: 0 });

test("a profile file is served with the carrier's description, without what a fit adds beside", async () => {
  const file = profileFile(JSON.stringify({ ...profile(), basis: { recordings: 1 }, notes: ["thin"], set: ["rest"] }));
  const env = { ...hideEnv, HIDE_PROFILE_FILE: file };
  const r = await resolveTransportInfo(env, { now: 0, fetchImpl: describing(), lookup: nowhere });
  assert.deepEqual(r.hide, { ...HIDE, profile: profile() });
  // No file named: the description is the one it was, and the apps use
  // the profile they were built with.
  __resetGatewayKeyCache();
  const plain = await resolveTransportInfo(hideEnv, { now: 0, fetchImpl: describing(), lookup: nowhere });
  assert.deepEqual(plain.hide, HIDE);
});

test("the profile kept beside the core is one the server serves", async () => {
  const kept = JSON.parse(fs.readFileSync(KEPT_PROFILE, "utf8"));
  const served = validProfile(kept);
  assert.ok(served);
  assert.deepEqual(served.scroll, kept.scroll);
  assert.equal("basis" in served, false);
});

test("a profile is served only beside a carrier", async () => {
  const env = { ...hideEnv, HIDE_PROFILE_FILE: profileFile(JSON.stringify(profile())) };
  const none = fakeFetch(() => ({ keys: [key()] }), { n: 0 });
  const r = await resolveTransportInfo(env, { now: 0, fetchImpl: none, lookup: nowhere });
  assert.equal("hide" in r, false);
  __resetGatewayKeyCache();
  const off = await resolveTransportInfo(
    { ...env, HIDE_ENABLED: "0" },
    { now: 0, fetchImpl: describing(), lookup: nowhere },
  );
  assert.equal("hide" in off, false);
});

test("what is not a profile is not served, and the carrier is described all the same", async () => {
  const bad: unknown[] = [
    null,
    "profile",
    7,
    [],
    { ...profile(), v: 2 },
    { ...profile(), v: undefined },
    { ...profile(), deadline: "3000" },
    { ...profile(), deadline: -1 },
    { ...profile(), deadline: 1.5 },
    { ...profile(), scroll: undefined },
    { ...profile(), scroll: null },
    { ...profile(), post: { ...kind(), lasts: undefined } },
    { ...profile(), fetch: { ...kind(), up: nine(2048).slice(1) } },
    { ...profile(), open: { ...kind(), down: [...nine(1).slice(1), -1] } },
    { ...profile(), open: { ...kind(), requests: [...nine(1).slice(1), 1.5] } },
    { ...profile(), pause: undefined },
    { ...profile(), rest: "soon" },
    { ...profile(), more: [...nine(1), 1] },
    { ...profile(), dwell: [...nine(1).slice(1), "1"] },
    { ...profile(), pace: [...nine(1).slice(1), 2 ** 32] },
    { ...profile(), weight: {} },
  ];
  for (const p of bad) {
    assert.equal(validProfile(p), null, JSON.stringify(p));
    __resetGatewayKeyCache();
    const env = { ...hideEnv, HIDE_PROFILE_FILE: profileFile(JSON.stringify(p)) };
    const r = await resolveTransportInfo(env, { now: 0, fetchImpl: describing(), lookup: nowhere });
    assert.deepEqual(r.hide, HIDE, JSON.stringify(p));
  }
  for (const file of [profileFile("{ not json"), path.join(os.tmpdir(), "hqchat-no-such-profile.json"), "  "]) {
    __resetGatewayKeyCache();
    const env = { ...hideEnv, HIDE_PROFILE_FILE: file };
    const r = await resolveTransportInfo(env, { now: 0, fetchImpl: describing(), lookup: nowhere });
    assert.deepEqual(r.hide, HIDE, file);
  }
});

test("a profile file is read again a minute later, and another file at once", async () => {
  const file = profileFile(JSON.stringify(profile()));
  const env = { ...hideEnv, HIDE_PROFILE_FILE: file };
  const f = describing();
  const first = await resolveTransportInfo(env, { now: 0, fetchImpl: f, lookup: nowhere });
  assert.equal(first.hide?.profile?.deadline, 3000);
  fs.writeFileSync(file, JSON.stringify({ ...profile(), deadline: 2000 }));
  const soon = await resolveTransportInfo(env, { now: 59_999, fetchImpl: f, lookup: nowhere });
  assert.equal(soon.hide?.profile?.deadline, 3000, "within the minute, the one already read");
  const later = await resolveTransportInfo(env, { now: 60_000, fetchImpl: f, lookup: nowhere });
  assert.equal(later.hide?.profile?.deadline, 2000);
  const other = profileFile(JSON.stringify({ ...profile(), deadline: 1000 }));
  const moved = await resolveTransportInfo(
    { ...env, HIDE_PROFILE_FILE: other },
    { now: 60_001, fetchImpl: f, lookup: nowhere },
  );
  assert.equal(moved.hide?.profile?.deadline, 1000);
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
