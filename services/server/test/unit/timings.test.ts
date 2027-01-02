// The journal's line on how long requests take: one a minute, by route, with
// nothing in it that says who asked or what for.

import assert from "node:assert/strict";
import { test } from "node:test";
import { routeOf, Timings } from "../../src/server/timings";

test("a route is the method and the path, with the query left out", () => {
  assert.equal(routeOf("GET", "/friends"), "GET /friends");
  assert.equal(routeOf("POST", "/friends/invite"), "POST /friends/invite");
  assert.equal(routeOf("GET", "/users?username=somebody"), "GET /users");
  assert.equal(routeOf("GET", "/"), "GET /");
});

test("whatever in a path is not a short lowercase word is taken out", () => {
  const id = "ab".repeat(32);
  assert.equal(routeOf("GET", `/peer/${id}/key`), "GET /peer/:x/key");
  assert.equal(routeOf("GET", "/donate/Thanks"), "GET /donate/:x");
  assert.equal(routeOf("GET", "/wp-admin/setup.php"), "GET /wp-admin/:x");
  assert.equal(routeOf("GET", "/a-word-that-is-far-too-long"), "GET /:x");
  assert.equal(routeOf("GET", "/a/b/c/d/e/f"), "GET /a/b/c/d/…");
  assert.equal(routeOf("get /x http/1.1", "/friends"), "OTHER /friends");
});

test("a line counts the requests and names each route with its average and its longest", () => {
  const t = new Timings();
  t.note("GET /friends", 10);
  t.note("GET /friends", 30);
  t.note("POST /report", 1500);
  assert.equal(
    t.line(),
    "[http] 3 requests, 1 of a second or more; POST /report n=1 avg=1500ms max=1500ms; GET /friends n=2 avg=20ms max=30ms",
  );
});

test("a line starts the count over, and a minute with no request has no line", () => {
  const t = new Timings();
  assert.equal(t.line(), null);
  t.note("GET /friends", 5);
  assert.ok(t.line());
  assert.equal(t.line(), null);
});

test("only so many routes are told apart and named", () => {
  const t = new Timings();
  for (let i = 0; i < 60; i++) t.note(`GET /r${i}`, 60 - i);
  t.note("GET /r0", 1);
  const line = t.line() as string;
  assert.match(line, /^\[http\] 61 requests, 0 of a second or more; /);
  // 48 routes told apart, the other 12 counted as one; twelve named.
  assert.match(line, /; and 37 more routes$/);
  assert.match(line, /other n=12 avg=7ms max=12ms/);
  assert.match(line, /GET \/r0 n=2 avg=31ms max=60ms/);
  assert.equal(line.split("; ").length, 14);
});

test("requests that came without the edge's certificate are counted, by route, and only when there are some", () => {
  const t = new Timings();
  t.note("GET /friends", 10);
  assert.doesNotMatch(t.line() as string, /certificate/);
  t.note("GET /friends", 10);
  t.note("GET /usage/online", 5, true);
  t.note("GET /usage/online", 5, true);
  t.note("GET /supporters", 5, true);
  t.note("GET /supporters", 5);
  assert.match(t.line() as string, /; 3 without the edge's certificate: GET \/usage\/online 2, GET \/supporters 1$/);
});
