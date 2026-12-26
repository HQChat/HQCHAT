// The wire recorder (test/shape/recorder.ts): a relay that passes bytes
// through untouched and writes down what a viewer of the network would see of
// them — which connection, which way, how many bytes, when.

import assert from "node:assert/strict";
import * as net from "node:net";
import { test } from "node:test";
import { type Chunk, Recorder, type Sighting } from "../shape/recorder";

/** A server that answers every chunk with `answer(chunk)`. */
async function upstream(answer: (chunk: Buffer) => Buffer | null): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((sock) => {
    sock.on("data", (chunk: Buffer) => {
      const reply = answer(chunk);
      if (reply) sock.write(reply);
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

/** Writes `out` to `port` and resolves with the first `want` bytes that come back. */
function exchange(port: number, out: Buffer, want: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const got: Buffer[] = [];
    sock.on("connect", () => sock.write(out));
    sock.on("data", (chunk: Buffer) => {
      got.push(chunk);
      if (Buffer.concat(got).length >= want) {
        sock.end();
        resolve(Buffer.concat(got));
      }
    });
    sock.on("error", reject);
  });
}

const chunks = (rec: Recorder) => rec.events().filter((e): e is Chunk => e.kind === "chunk");
const sum = (list: Chunk[], dir: "up" | "down") => list.filter((c) => c.dir === dir).reduce((n, c) => n + c.bytes, 0);

/** Lets the relay's close events land. */
const settle = () => new Promise((r) => setTimeout(r, 50));

test("bytes pass both ways unchanged, and their sizes are recorded by direction", async () => {
  const up = await upstream((chunk) => Buffer.concat([chunk, chunk]));
  const rec = new Recorder();
  const port = await rec.relay("broker", { host: "127.0.0.1", port: up.port });

  const out = Buffer.from("x".repeat(700));
  const back = await exchange(port, out, 1400);
  await settle();

  assert.equal(back.toString(), "x".repeat(1400), "the relay changes nothing");
  assert.equal(sum(chunks(rec), "up"), 700);
  assert.equal(sum(chunks(rec), "down"), 1400);
  assert.ok(
    chunks(rec).every((c) => c.flow === "broker"),
    "every chunk names its flow",
  );
  await rec.close();
  up.close();
});

test("each connection gets its own number, with its opening and closing", async () => {
  const up = await upstream((chunk) => chunk);
  const rec = new Recorder();
  const port = await rec.relay("api", { host: "127.0.0.1", port: up.port });

  await exchange(port, Buffer.from("one"), 3);
  await exchange(port, Buffer.from("two"), 3);
  await settle();

  const opened = rec.events().filter((e) => e.kind === "open");
  const closed = rec.events().filter((e) => e.kind === "close");
  assert.equal(opened.length, 2);
  assert.equal(closed.length, 2);
  assert.notEqual(opened[0]!.conn, opened[1]!.conn);
  await rec.close();
  up.close();
});

test("two relays keep their flows apart", async () => {
  const up = await upstream((chunk) => chunk);
  const rec = new Recorder();
  const a = await rec.relay("a.api", { host: "127.0.0.1", port: up.port });
  const b = await rec.relay("b.api", { host: "127.0.0.1", port: up.port });

  await exchange(a, Buffer.alloc(10), 10);
  await exchange(b, Buffer.alloc(20), 20);
  await settle();

  const of = (flow: string) =>
    sum(
      chunks(rec).filter((c) => c.flow === flow),
      "up",
    );
  assert.equal(of("a.api"), 10);
  assert.equal(of("b.api"), 20);
  await rec.close();
  up.close();
});

test("marks sit in the record in the order things happened, on one clock", async () => {
  const up = await upstream((chunk) => chunk);
  let clock = 1000;
  const rec = new Recorder({ now: () => clock });
  const port = await rec.relay("api", { host: "127.0.0.1", port: up.port });

  rec.mark("before");
  clock = 2000;
  await exchange(port, Buffer.from("ping"), 4);
  clock = 3000;
  rec.mark("after");

  const kinds = rec
    .events()
    .filter((e) => e.kind === "mark" || e.kind === "chunk")
    .map((e) => (e.kind === "mark" ? e.label : e.kind));
  assert.equal(kinds[0], "before");
  assert.equal(kinds.at(-1), "after");
  assert.ok(kinds.includes("chunk"));
  assert.equal(rec.events()[0]!.t, 1000);
  assert.ok(
    rec.events().every((e, i, all) => i === 0 || e.t >= all[i - 1]!.t),
    "time never runs backwards",
  );
  await rec.close();
  up.close();
});

test("a marker is sighted once per connection and direction, even split across two chunks", async () => {
  // The server answers in two writes that cut the marker in half.
  const server = net.createServer((sock) => {
    sock.on("data", () => {
      sock.write(Buffer.from("....cv/0123"));
      setTimeout(() => sock.write(Buffer.from("456789abcdef and again cv/0123456789abcdef")), 20);
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const rec = new Recorder({ markers: { topic: /cv\/[0-9a-f]{16}/ } });
  const port = await rec.relay("b.broker", { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });

  await exchange(port, Buffer.from("hello"), 11 + 42);
  await settle();

  const seen = rec.events().filter((e): e is Sighting => e.kind === "seen");
  assert.equal(seen.length, 1, "one sighting, not one per occurrence");
  assert.equal(seen[0]!.marker, "topic");
  assert.equal(seen[0]!.dir, "down");
  assert.equal(seen[0]!.flow, "b.broker");
  await rec.close();
  server.close();
});

test("bytes that hold no marker leave no sighting, and the record never keeps the bytes", async () => {
  const up = await upstream((chunk) => chunk);
  const rec = new Recorder({ markers: { topic: /cv\/[0-9a-f]{16}/ } });
  const port = await rec.relay("a.broker", { host: "127.0.0.1", port: up.port });

  await exchange(port, Buffer.from("cv/short and nothing else"), 25);
  await settle();

  assert.equal(rec.events().filter((e) => e.kind === "seen").length, 0);
  assert.ok(!JSON.stringify(rec.events()).includes("nothing else"), "sizes and times only");
  await rec.close();
  up.close();
});

test("a target that refuses closes the client's connection and is recorded as closed", async () => {
  // A port nothing listens on: bind, read the number, release.
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const dead = (probe.address() as net.AddressInfo).port;
  await new Promise((r) => probe.close(r));

  const rec = new Recorder();
  const port = await rec.relay("broker", { host: "127.0.0.1", port: dead });
  await new Promise<void>((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    sock.on("close", () => resolve());
    sock.on("error", () => {});
  });
  await settle();

  assert.equal(rec.events().filter((e) => e.kind === "close").length, 1);
  assert.equal(chunks(rec).length, 0);
  await rec.close();
});

test("closing the recorder ends its relays and the connections through them", async () => {
  const up = await upstream(() => null);
  const rec = new Recorder();
  const port = await rec.relay("broker", { host: "127.0.0.1", port: up.port });
  const sock = net.connect({ host: "127.0.0.1", port });
  // The relay drops the connection: a reset is one of the ways that reads.
  sock.on("error", () => {});
  await new Promise((r) => sock.once("connect", r));
  const ended = new Promise((r) => sock.once("close", r));

  await rec.close();
  await ended;

  await assert.rejects(
    new Promise((_resolve, reject) => net.connect({ host: "127.0.0.1", port }).on("error", reject)),
    "nothing listens there any more",
  );
  up.close();
});

test("settled waits until the wire has been quiet for the time asked", async () => {
  // The server keeps answering for a while after the one request.
  const server = net.createServer((sock) => {
    sock.on("data", () => {
      for (const delay of [0, 60, 120]) setTimeout(() => sock.write(Buffer.from("more")), delay);
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const rec = new Recorder();
  const port = await rec.relay("api", { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
  const sock = net.connect({ host: "127.0.0.1", port });
  sock.on("error", () => {});
  await new Promise((r) => sock.once("connect", r));
  sock.write(Buffer.from("go"));
  await new Promise((r) => sock.once("data", r));

  await rec.settled(150);

  const list = chunks(rec);
  assert.equal(sum(list, "down"), 12, "all three answers landed before it resolved");
  const last = list.at(-1)!.t;
  const resolved = rec.events().length;
  rec.mark("after");
  assert.ok(rec.events()[resolved]!.t - last >= 150, "and the wire was quiet for the time asked");
  sock.destroy();
  await rec.close();
  server.close();
});

test("settled gives up at its limit on a wire that never goes quiet", async () => {
  const server = net.createServer((sock) => {
    const beat = setInterval(() => sock.write(Buffer.from(".")), 10);
    sock.on("close", () => clearInterval(beat));
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const rec = new Recorder();
  const port = await rec.relay("api", { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
  const sock = net.connect({ host: "127.0.0.1", port });
  sock.on("error", () => {});
  await new Promise((r) => sock.once("data", r));

  const started = Date.now();
  await rec.settled(500, 200);

  assert.ok(Date.now() - started < 450, "back after the limit, not after a quiet time that never comes");
  sock.destroy();
  await rec.close();
  server.close();
});
