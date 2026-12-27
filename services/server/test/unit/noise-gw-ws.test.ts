// noise-gw inside a WebSocket (gateway/ws-listener.ts): the same hqn/1 front
// door, reached through the web server by a client whose network lets no raw
// TCP through. Whoever ends that client's TLS on the way sees sealed frames
// only. Driven over real loopback sockets against a fake broker, with the
// TypeScript initiator on the client side.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import type * as http from "node:http";
import * as net from "node:net";
import { after, test } from "node:test";
import { core, type HqnSecret } from "@hqchat/common/core";
import WebSocket from "ws";
import { createGateway, type GatewayEvent, type GatewayLimits } from "../../src/gateway/gateway";
import { createWebSocketListener } from "../../src/gateway/ws-listener";
import {
  FrameReader,
  frame,
  HQC_CIPHERTEXT_BYTES,
  HQN_VERSION,
  HqnInitiator,
  type Kem,
  sealFrames,
  type Transport,
} from "../reference/protocol/noise";

const fakeKem: Kem = {
  encapsulate: () => {
    const ct = crypto.randomBytes(HQC_CIPHERTEXT_BYTES);
    return { ct, ss: crypto.createHash("sha256").update(ct).digest() };
  },
  decapsulate: (_sk, ct) => crypto.createHash("sha256").update(ct).digest(),
};
const KEY = new core.GatewayKeyPair({ keyId: 3, x25519: crypto.randomBytes(32), hqcSeed: crypto.randomBytes(32) });
const KEY_PUB = { keyId: KEY.keyId, x25519: KEY.publicKey().x25519, hqc: KEY.publicKey().hqc };

const CONNECT = (() => {
  const vh = Buffer.concat([Buffer.from([0x00, 0x04]), Buffer.from("MQTT"), Buffer.from([0x04, 0x02, 0x00, 0x3c])]);
  const id = Buffer.from("ab".repeat(32), "utf8");
  const body = Buffer.concat([vh, Buffer.from([id.length >> 8, id.length & 0xff]), id]);
  return Buffer.concat([Buffer.from([0x10, body.length]), body]);
})();
const CONNACK = Buffer.from([0x20, 0x02, 0x00, 0x00]);

const toClose: { close: () => unknown }[] = [];
after(() => {
  for (const s of toClose) s.close();
});

/** A fake broker: answers CONNECT with CONNACK, then echoes. */
async function fakeBroker() {
  const received: Buffer[] = [];
  const server = net.createServer((s) => {
    let first = true;
    s.on("data", (d: Buffer) => {
      received.push(d);
      s.write(first ? CONNACK : d);
      first = false;
    });
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  toClose.push(server);
  return { port: (server.address() as net.AddressInfo).port, received };
}

async function gateway(o: { limits?: Partial<GatewayLimits>; maxMessageBytes?: number } = {}) {
  const broker = await fakeBroker();
  const events: GatewayEvent[] = [];
  let decaps = 0;
  const gw = createGateway({
    keys: new Map([[KEY.keyId, KEY]]),
    decapsulate: async (_k, ct): Promise<HqnSecret> => {
      decaps++;
      return core.HqnSecret.fromBytes(fakeKem.decapsulate(Buffer.alloc(0), ct));
    },
    upstream: { host: "127.0.0.1", port: broker.port },
    ...(o.limits ? { limits: o.limits } : {}),
    onEvent: (e) => events.push(e),
  });
  const listener: http.Server = createWebSocketListener({
    path: "/hqn",
    accept: gw.accept,
    ...(o.maxMessageBytes ? { maxMessageBytes: o.maxMessageBytes } : {}),
  });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  toClose.push(listener);
  const port = (listener.address() as net.AddressInfo).port;
  return { ...gw, broker, events, port, decaps: () => decaps };
}

/** Opens a WebSocket; resolves once it is open, rejects when it is refused. */
function open(port: number, path = "/hqn", headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, ["mqtt"], { headers });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

const closed = (ws: WebSocket) =>
  new Promise<void>((r) => {
    if (ws.readyState === WebSocket.CLOSED) r();
    else ws.once("close", () => r());
  });

/** Waits, two seconds at most, for what the far end does a moment after this end sees the close. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(done(), what);
}

/** The hqn/1 client side over an open WebSocket: msg1 with the CONNECT, msg2, then a transport. */
async function handshake(ws: WebSocket) {
  const init = new HqnInitiator(KEY_PUB, { kem: fakeKem });
  const reader = new FrameReader();
  const frames: Buffer[] = [];
  let transport: Transport | null = null;
  const waiters: (() => void)[] = [];
  ws.on("message", (d: Buffer) => {
    reader.push(d);
    for (let f = reader.next(); f; f = reader.next()) {
      if (!transport) transport = init.readMessage2(f).transport;
      else frames.push(transport.recv.decryptWithAd(Buffer.alloc(0), f));
    }
    for (const w of waiters.splice(0)) w();
  });
  ws.send(Buffer.concat([Buffer.from([HQN_VERSION, KEY.keyId]), frame(init.writeMessage1(CONNECT))]));
  const nextFrame = async (): Promise<Buffer> => {
    while (frames.length === 0) await new Promise<void>((r) => waiters.push(r));
    return frames.shift()!;
  };
  return { nextFrame, t: () => transport as unknown as Transport };
}

test("inside a WebSocket the CONNECT reaches the broker and the stream flows both ways, sealed", async () => {
  const gw = await gateway();
  const ws = await open(gw.port);
  assert.equal(ws.protocol, "mqtt", "the subprotocol the shells ask for is granted");
  const c = await handshake(ws);

  assert.ok((await c.nextFrame()).equals(CONNACK), "CONNACK arrives as the first transport frame");
  assert.ok(Buffer.concat(gw.broker.received).subarray(0, CONNECT.length).equals(CONNECT));

  const publish = Buffer.from([0x30, 0x05, 0x00, 0x01, 0x74, 0x68, 0x69]);
  ws.send(sealFrames(c.t().send, publish));
  assert.ok((await c.nextFrame()).equals(publish), "an upstream packet reaches the broker and its echo comes back");
  assert.equal(gw.stats().established, 1);
  ws.terminate();
});

test("a handshake cut across several WebSocket messages is still one handshake", async () => {
  const gw = await gateway();
  const ws = await open(gw.port);
  const init = new HqnInitiator(KEY_PUB, { kem: fakeKem });
  const all = Buffer.concat([Buffer.from([HQN_VERSION, KEY.keyId]), frame(init.writeMessage1(CONNECT))]);
  const got = new Promise<Buffer>((r) => ws.once("message", (d: Buffer) => r(d)));
  ws.send(all.subarray(0, 1));
  ws.send(all.subarray(1, 700));
  ws.send(all.subarray(700));
  const reader = new FrameReader();
  reader.push(await got);
  const msg2 = reader.next();
  assert.ok(msg2, "msg2 came back");
  init.readMessage2(msg2);
  ws.terminate();
});

test("when the client goes, the gateway lets go of its place and of the broker", async () => {
  const gw = await gateway();
  const ws = await open(gw.port);
  const c = await handshake(ws);
  await c.nextFrame();
  assert.equal(gw.stats().established, 1);
  ws.terminate();
  await until(() => gw.stats().established === 0, "an established link is released");
  assert.ok(gw.events.some((e) => e.t === "closed"));

  // Gone before the handshake is complete: the half-open place is given back at once.
  const early = await open(gw.port);
  early.send(Buffer.from([HQN_VERSION, KEY.keyId]));
  await until(() => gw.stats().halfOpen === 1, "the handshake is under way");
  early.terminate();
  await until(() => gw.stats().halfOpen === 0, "a half-open link is released");
});

test("a client that resets its connection takes nothing down with it", async () => {
  const gw = await gateway();
  const raw = net.connect(gw.port, "127.0.0.1");
  await new Promise<void>((r) => raw.once("connect", () => r()));
  raw.write(
    [
      "GET /hqn HTTP/1.1",
      "Host: 127.0.0.1",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`,
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Protocol: mqtt",
      "",
      "",
    ].join("\r\n"),
  );
  await new Promise<void>((r) => raw.once("data", () => r()));
  await until(() => gw.stats().halfOpen === 1, "the gateway holds the link");
  raw.resetAndDestroy();
  await until(() => gw.stats().halfOpen === 0, "the gateway let go of the reset link");

  // The listener is still there for the next client.
  const ws = await open(gw.port);
  const c = await handshake(ws);
  assert.ok((await c.nextFrame()).equals(CONNACK));
  ws.terminate();
});

test("MQTT sent as it is to the sealed path is closed without an answer and costs no decapsulation", async () => {
  const gw = await gateway();
  const ws = await open(gw.port);
  let answered = false;
  ws.on("message", () => {
    answered = true;
  });
  ws.send(CONNECT);
  await closed(ws);
  assert.equal(answered, false);
  assert.equal(gw.decaps(), 0);
  assert.equal(gw.stats().refused.header, 1);
});

test("any other path, and a request that is no WebSocket, get no answer at all", async () => {
  const gw = await gateway();
  await assert.rejects(open(gw.port, "/mqtt"));
  await assert.rejects(open(gw.port, "/hqn/extra"));
  await assert.rejects(open(gw.port, "/hqn?x=1"));
  await assert.rejects(fetch(`http://127.0.0.1:${gw.port}/hqn`));
  assert.equal(gw.stats().halfOpen, 0);
});

test("the limits count the address the web server reports, not the web server's own", async () => {
  const gw = await gateway({ limits: { perIpHandshakesPerMinute: 1 } });
  const from = (ip: string) => open(gw.port, "/hqn", { "x-real-ip": ip });

  const first = await from("203.0.113.9");
  const again = await from("203.0.113.9");
  await closed(again);
  const refused = gw.events.find((e) => e.t === "refused");
  assert.deepEqual(refused, { t: "refused", reason: "ip-rate", ip: "203.0.113.9" });

  const other = await from("203.0.113.10");
  const c = await handshake(other);
  assert.ok((await c.nextFrame()).equals(CONNACK), "another address is not held back");
  first.terminate();
  other.terminate();
});

test("a reported address that is no address is not believed", async () => {
  const gw = await gateway({ limits: { perIpHandshakesPerMinute: 1 } });
  const a = await open(gw.port, "/hqn", { "x-real-ip": "not-an-address" });
  const b = await open(gw.port, "/hqn", { "x-real-ip": "also, not" });
  await closed(b);
  const refused = gw.events.find((e) => e.t === "refused");
  assert.ok(
    refused && refused.t === "refused" && net.isIP(refused.ip.replace(/^::ffff:/, "")) !== 0,
    "counted under the peer's own address",
  );
  a.terminate();
});

test("a message past the size limit ends the link", async () => {
  // The limit leaves room for the handshake, whose first message carries a KEM ciphertext.
  const gw = await gateway({ maxMessageBytes: 32 * 1024 });
  const ws = await open(gw.port);
  const c = await handshake(ws);
  await c.nextFrame();
  ws.send(Buffer.alloc(64 * 1024));
  await closed(ws);
  await until(() => gw.stats().established === 0, "the gateway lets go of the link");
});
