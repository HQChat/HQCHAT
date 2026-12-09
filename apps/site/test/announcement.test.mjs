/**
 * The announcement (src/index.js): the fixed-format feed the apps read, the
 * page, and the password-protected editor that publishes or clears it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://hqchat.app";
const PASSWORD = "correct horse battery staple";

/** A Workers KV namespace in memory. */
function memoryKv() {
  const map = new Map();
  return {
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => {
      map.set(k, v);
    },
    delete: async (k) => {
      map.delete(k);
    },
  };
}

/** A hash in the format scripts/hash-password.mjs prints. */
async function hashOf(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, key, 256);
  const b64 = (b) => Buffer.from(b).toString("base64url");
  return `pbkdf2-sha256$100000$${b64(salt)}$${b64(bits)}`;
}

async function announceEnv() {
  return { ANNOUNCEMENTS: memoryKv(), ANNOUNCE_PASSWORD_HASH: await hashOf(PASSWORD) };
}

function edit(env, fields, headers = {}) {
  return worker.fetch(
    new Request(`${ORIGIN}/announcement/edit`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "cf-connecting-ip": "198.51.100.7",
        ...headers,
      },
      body: new URLSearchParams(fields),
    }),
    env,
  );
}

async function feed(env) {
  return (await worker.fetch(new Request(`${ORIGIN}/announcement.json`), env)).json();
}

test("the feed is version 1, and says null when nothing is announced or the store is missing", async () => {
  for (const env of [undefined, {}, await announceEnv()]) {
    const res = await worker.fetch(new Request(`${ORIGIN}/announcement.json`), env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/json/);
    assert.match(res.headers.get("cache-control"), /max-age=60/);
    assert.deepEqual(await res.json(), { version: 1, announcement: null });
  }
  const page = await (await worker.fetch(new Request(`${ORIGIN}/announcement`))).text();
  assert.match(page, /nothing to announce/);
  assert.match(page, /noindex/, "what the page says changes: it is not indexed");
});

test("a published announcement reaches the feed and the page as plain text", async () => {
  const env = await announceEnv();
  const text = "HQChat upgrades its encryption on Monday.\n\n<b>Update</b> the app & sign in again.";
  const res = await edit(env, { password: PASSWORD, action: "publish", text: `  ${text.replace(/\n/g, "\r\n")}  ` });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");

  const { version, announcement } = await feed(env);
  assert.equal(version, 1);
  assert.equal(announcement.text, text, "trimmed, line breaks as \\n, nothing else changed");
  assert.match(announcement.id, /^[A-Za-z0-9_-]{16}$/);
  assert.ok(!Number.isNaN(Date.parse(announcement.publishedAt)));
  assert.deepEqual(Object.keys(announcement).sort(), ["id", "publishedAt", "text"], "the fixed format, nothing more");

  const page = await (await worker.fetch(new Request(`${ORIGIN}/announcement`), env)).text();
  assert.ok(
    page.includes("&lt;b&gt;Update&lt;/b&gt; the app &amp; sign in again."),
    "the text is escaped, never markup",
  );
  assert.ok(!page.includes("<b>Update</b>"));
  assert.match(page, /Monday\.<br><br>/);

  await edit(env, { password: PASSWORD, action: "publish", text });
  assert.notEqual((await feed(env)).announcement.id, announcement.id, "every publish is a new id");

  await edit(env, { password: PASSWORD, action: "clear" });
  assert.equal((await feed(env)).announcement, null);
});

test("a wrong password changes nothing, and five lock the address out", async () => {
  const env = await announceEnv();
  for (let i = 0; i < 5; i++) {
    const res = await edit(env, { password: "guess", action: "publish", text: "owned" });
    assert.equal(res.status, 403);
  }
  assert.equal((await feed(env)).announcement, null);
  const locked = await edit(env, { password: PASSWORD, action: "publish", text: "now?" });
  assert.equal(locked.status, 429, "even the right password waits out the lockout");
  assert.equal((await feed(env)).announcement, null);
  const elsewhere = await edit(
    env,
    { password: PASSWORD, action: "publish", text: "ok" },
    { "cf-connecting-ip": "203.0.113.9" },
  );
  assert.equal(elsewhere.status, 200, "the lockout is per address");
});

test("the editor refuses another site's post and an overlong or empty text", async () => {
  const env = await announceEnv();
  const evil = await edit(
    env,
    { password: PASSWORD, action: "publish", text: "x" },
    { origin: "https://evil.example" },
  );
  assert.equal(evil.status, 403);
  assert.equal((await edit(env, { password: PASSWORD, action: "publish", text: "x".repeat(2001) })).status, 400);
  assert.equal((await edit(env, { password: PASSWORD, action: "publish", text: "   " })).status, 400);
  assert.equal((await feed(env)).announcement, null);
});

test("the editor's own form posts, as a browser sends them, are accepted", async () => {
  // What Safari and Chrome send for this page's form: the site's no-referrer
  // made the Origin "null", and Sec-Fetch-Site says it is the site itself.
  const env = await announceEnv();
  const own = await edit(
    env,
    { password: PASSWORD, action: "publish", text: "from the form" },
    { origin: "null", "sec-fetch-site": "same-origin" },
  );
  assert.equal(own.status, 200);
  assert.equal((await feed(env)).announcement.text, "from the form");

  const page = await worker.fetch(new Request(`${ORIGIN}/announcement/edit`), env);
  assert.equal(page.headers.get("referrer-policy"), "same-origin", "so the form's POST carries its real origin");
});

test("a post another site sends is refused, however it presents itself", async () => {
  const env = await announceEnv();
  const cases = [
    { origin: ORIGIN, "sec-fetch-site": "cross-site" },
    { origin: ORIGIN, "sec-fetch-site": "same-site" },
    { origin: "null" },
    { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  ];
  for (const headers of cases) {
    const res = await edit(env, { password: PASSWORD, action: "publish", text: "x" }, headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
  assert.equal((await feed(env)).announcement, null);
});

test("the editor runs only when the deployment gives it a store and a password hash", async () => {
  const env = await announceEnv();
  for (const missing of [
    undefined,
    { ANNOUNCEMENTS: memoryKv() },
    { ANNOUNCE_PASSWORD_HASH: env.ANNOUNCE_PASSWORD_HASH },
  ]) {
    const res = await worker.fetch(new Request(`${ORIGIN}/announcement/edit`), missing);
    assert.equal(res.status, 503, "no store or no hash: editing is off");
  }
  const form = await (await worker.fetch(new Request(`${ORIGIN}/announcement/edit`), env)).text();
  assert.match(form, /<form method="post" action="\/announcement\/edit">/);
  assert.match(form, /type="password"/);
  assert.match(form, /noindex/);
});
