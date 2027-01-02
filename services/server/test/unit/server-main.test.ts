import assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";
import { setLogLevel } from "@hqchat/common/logger";
import { createServerHandler, reportTimings } from "../../src/server/main";
import { Timings } from "../../src/server/timings";

function tagged(name: string): http.RequestListener {
  return (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ handledBy: name }));
  };
}

async function get(handler: http.RequestListener, method: string, path: string, headers: Record<string, string> = {}) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
    return { status: res.status, body: await res.json(), requestId: res.headers.get("x-request-id") };
  } finally {
    server.close();
  }
}

const handler = createServerHandler({
  auth: tagged("auth"),
  api: tagged("api"),
  brokerProblems: () => ["emqx.x: down"],
});

test("/health reports the version and the broker's problems", async () => {
  const r = await get(handler, "GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(typeof r.body.version, "string");
  assert.deepEqual(r.body.broker, ["emqx.x: down"]);
});

test("/usage/online answers the public feed, and only to GET", async () => {
  const r = await get(handler, "GET", "/usage/online");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { version: 2, online: null });
  assert.equal((await get(handler, "POST", "/usage/online")).body.handledBy, "api");
});

test("auth paths and the broker hooks go to the auth service", async () => {
  for (const path of ["/auth/init", "/auth/transport", "/mqtt/authn", "/mqtt/authn/internal", "/mqtt/authz"]) {
    assert.equal((await get(handler, "POST", path)).body.handledBy, "auth", path);
  }
});

test("everything else goes to the REST API", async () => {
  for (const path of ["/friends", "/info", "/peer/x/key", "/authx"]) {
    assert.equal((await get(handler, "GET", path)).body.handledBy, "api", path);
  }
});

test("every response carries a request id, the caller's when well-formed", async () => {
  for (const path of ["/health", "/auth/init", "/friends"]) {
    assert.match(String((await get(handler, "GET", path)).requestId), /^[0-9a-f-]{36}$/, path);
  }
  assert.equal((await get(handler, "GET", "/friends", { "x-request-id": "abc-123" })).requestId, "abc-123");
  assert.match(
    String((await get(handler, "GET", "/friends", { "x-request-id": "not a valid id" })).requestId),
    /^[0-9a-f-]{36}$/,
  );
});

test("each request's duration is counted under its route, whichever part answered", async () => {
  const timings = new Timings();
  const timed = createServerHandler({
    auth: tagged("auth"),
    api: tagged("api"),
    brokerProblems: () => [],
    timings,
  });
  await get(timed, "GET", "/health");
  await get(timed, "POST", "/auth/init");
  await get(timed, "GET", `/peer/${"ab".repeat(32)}/key?x=1`);
  await get(timed, "GET", "/friends");
  await get(timed, "GET", "/friends");
  // The count is taken when the connection's answer is done, a moment after the caller has it.
  for (let i = 0; i < 100 && counted(timings) < 5; i++) await new Promise((r) => setTimeout(r, 5));
  const line = timings.line() as string;
  assert.match(line, /^\[http\] 5 requests, 0 of a second or more; /);
  for (const route of ["GET /health n=1", "POST /auth/init n=1", "GET /peer/:x/key n=1", "GET /friends n=2"]) {
    assert.ok(line.includes(route), `${route} is missing from: ${line}`);
  }
});

/** Requests counted so far. */
function counted(timings: Timings): number {
  const routes = (timings as unknown as { routes: Map<string, { n: number }> }).routes;
  return [...routes.values()].reduce((n, t) => n + t.n, 0);
}

test("the line on durations is written once a minute, and only when there were requests", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lines: string[] = [];
  const saved = console.log;
  setLogLevel("info");
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  const timings = new Timings();
  const timer = reportTimings(timings);
  try {
    t.mock.timers.tick(60_000);
    assert.deepEqual(lines, [], "a minute with no request writes nothing");
    timings.note("GET /friends", 12);
    t.mock.timers.tick(59_999);
    assert.deepEqual(lines, []);
    t.mock.timers.tick(1);
    assert.equal(lines.length, 1);
    assert.match(String(lines[0]), /\[http\] 1 requests, 0 of a second or more; GET \/friends n=1 avg=12ms max=12ms$/);
  } finally {
    clearInterval(timer);
    console.log = saved;
    setLogLevel("silent");
  }
});

test("a request the web host could not tie to the edge is counted as such", async () => {
  const timings = new Timings();
  const timed = createServerHandler({ auth: tagged("auth"), api: tagged("api"), brokerProblems: () => [], timings });
  await get(timed, "GET", "/friends", { "x-edge-cert": "SUCCESS" });
  await get(timed, "GET", "/friends");
  await get(timed, "GET", "/friends", { "x-edge-cert": "" });
  await get(timed, "GET", "/usage/online", { "x-edge-cert": "NONE" });
  await get(timed, "GET", "/supporters", { "x-edge-cert": "FAILED:self-signed certificate" });
  for (let i = 0; i < 100 && counted(timings) < 5; i++) await new Promise((r) => setTimeout(r, 5));
  const line = String(timings.line());
  assert.match(line, /; 2 without the edge's certificate: /);
  assert.ok(line.includes("GET /usage/online 1") && line.includes("GET /supporters 1"), line);
  assert.ok(!/certificate: .*GET \/friends/.test(line), line);
});
