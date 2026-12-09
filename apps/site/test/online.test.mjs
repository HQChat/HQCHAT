/**
 * The front page's "people online" line: printed from the server's
 * /usage/online range, and left out whenever that cannot be trusted.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://hqchat.app";
const ONLINE_URL = "https://api.hqchat.example/usage/online";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** The front page, with the server answering `answer` (a body, or a function). */
async function home(answer, env = { ONLINE_URL }) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    if (typeof answer === "function") return answer(url, init);
    return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
  };
  const res = await worker.fetch(new Request(`${ORIGIN}/`), env);
  assert.equal(res.status, 200);
  return { page: await res.text(), asked };
}

const feed = (min, max) => ({ version: 1, online: { min, max, from: "x", to: "y" } });

test("a range is printed as a range", async () => {
  const { page, asked } = await home(feed(20, 29));
  assert.deepEqual(asked, [ONLINE_URL]);
  assert.match(page, /<p class="note online"><i aria-hidden="true"><\/i>20–29 people online now/);
});

test("the lowest range reads as fewer than ten", async () => {
  const { page } = await home(feed(0, 9));
  assert.match(page, /fewer than 10 people online now/);
});

test("no line, and the page still answers, when the figure cannot be trusted", async () => {
  const bad = [
    { version: 1, online: null },
    { version: 2, online: { min: 10, max: 19 } },
    feed(-1, 9),
    feed(10, 9),
    feed(1.5, 9),
    feed("<b>10</b>", 19),
    "not json",
  ];
  for (const body of bad) {
    const { page } = await home(body);
    assert.doesNotMatch(page, /people online/, JSON.stringify(body));
  }
  for (const answer of [
    () => new Response("down", { status: 502 }),
    () => {
      throw new TypeError("network");
    },
  ]) {
    const { page } = await home(answer);
    assert.doesNotMatch(page, /people online/);
  }
});

test("without the binding the server is not asked", async () => {
  const { page, asked } = await home(feed(20, 29), {});
  assert.deepEqual(asked, []);
  assert.doesNotMatch(page, /people online|<!--online-->/);
});
