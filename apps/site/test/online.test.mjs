/**
 * The "people online" line on /numbers: printed from the server's
 * /usage/online count, and left out whenever that cannot be trusted. The
 * front page does not carry it and does not ask the server.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://frncaa.com";
const ONLINE_URL = "https://api.hqchat.example/usage/online";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A page (the numbers page unless told otherwise), with the server answering `answer` (a body, or a function). */
async function home(answer, env = { ONLINE_URL }, path = "/numbers") {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    if (typeof answer === "function") return answer(url, init);
    return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
  };
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
  assert.equal(res.status, 200);
  return { page: await res.text(), asked };
}

const feed = (count) => ({ version: 2, online: { count, from: "x", to: "y" } });

test("the count is printed as it is, not rounded", async () => {
  const { page, asked } = await home(feed(23));
  assert.deepEqual(asked, [ONLINE_URL]);
  assert.match(page, /<p class="note online"><i aria-hidden="true"><\/i>23 people online now · updated/);
  assert.doesNotMatch(page, /rounded/);
});

test("one is a person, none is still a number", async () => {
  assert.match((await home(feed(1))).page, /<\/i>1 person online now/);
  assert.match((await home(feed(0))).page, /<\/i>0 people online now/);
});

test("no line, and the page still answers, when the figure cannot be trusted", async () => {
  const bad = [
    { version: 2, online: null },
    { version: 1, online: { min: 10, max: 19 } },
    { version: 3, online: { count: 10 } },
    { version: 2, online: { min: 10, max: 19 } },
    feed(-1),
    feed(1.5),
    feed("10"),
    feed("<b>10</b>"),
    "not json",
  ];
  for (const body of bad) {
    const { page } = await home(body);
    assert.doesNotMatch(page, /online now/, JSON.stringify(body));
  }
  for (const answer of [
    () => new Response("down", { status: 502 }),
    () => {
      throw new TypeError("network");
    },
  ]) {
    const { page } = await home(answer);
    assert.doesNotMatch(page, /online now/);
  }
});

test("without the binding the server is not asked", async () => {
  const { page, asked } = await home(feed(20), {});
  assert.deepEqual(asked, []);
  assert.doesNotMatch(page, /online now|<!--online-->/);
});

test("the front page carries no count, and does not ask the server for one", async () => {
  const { page, asked } = await home(feed(23), { ONLINE_URL }, "/");
  assert.deepEqual(asked, []);
  assert.doesNotMatch(page, /online now/);
});
