/**
 * What the pages say about the project itself: one name, one voice, the right
 * platforms, and a date that moves when the words do.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { locked, pages } from "../scripts/lock-pages.mjs";
import worker from "../src/index.js";

const ORIGIN = "https://frncaa.com";
const REPO_URL = "https://github.com/LigneLibre/Frncaa";
const text = async (path) => (await worker.fetch(new Request(`${ORIGIN}${path}`))).text();

/** The text of some markup. Tags are removed until none is left, so removing one cannot leave another behind. */
function strip(markup) {
  let out = markup;
  let before;
  do {
    before = out;
    out = out.replace(/<[^>]+>/g, " ");
  } while (out !== before);
  return out.replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}
const main = (body) => strip(body.slice(body.indexOf("<main"), body.indexOf("<footer")));

test("the clone commands enter the folder git makes, which is named after the repository", async () => {
  const page = await text("/open-source");
  const folder = REPO_URL.split("/").pop();
  assert.match(page, new RegExp(`git clone ${REPO_URL}\\ncd ${folder}\\n`));
  assert.doesNotMatch(page, /HQCHAT/);
});

test("the donate page names the platforms the app is released for, and speaks as the rest of the site does", async () => {
  const donate = main(await text("/donate"));
  assert.match(donate, /messenger for iPhone and iPad\./);
  assert.doesNotMatch(donate, /macOS/, "the Mac app is not released");
  assert.doesNotMatch(donate, /\bI\b/, "the site speaks as the project, never as one person in the first person");
  assert.doesNotMatch(donate, /demonstration/, "a donor funds a messenger, not a portfolio");
});

test("no sentence is written for a crawler and says so", async () => {
  assert.doesNotMatch(main(await text("/")), /the words people search with/);
});

test("robots.txt says which host its server rules are for", async () => {
  const robots = await text("/robots.txt");
  assert.doesNotMatch(robots, /on the same host/, "the server is on a host of its own");
  assert.match(robots, /hqchat\.app/);
  for (const rule of ["/auth/", "/mqtt", "/stripe/", "/health", "/donate/checkout"])
    assert.ok(robots.includes(`Disallow: ${rule}\n`), rule);
});

test("every page says what the app was called, for whoever arrives with the former name", async () => {
  for (const path of Object.keys(locked())) {
    const body = await text(path);
    const footer = strip(body.slice(body.indexOf("<footer"), body.indexOf("</footer>")));
    assert.match(footer, /Called hqChat until December 2026\./, path);
  }
});

test("a page's date moves when its words do, and only then", async () => {
  const record = locked();
  const now = await pages();
  assert.deepEqual(
    Object.keys(now).sort(),
    Object.keys(record).sort(),
    "run scripts/lock-pages.mjs: the record lists other pages than the sitemap",
  );
  for (const [path, page] of Object.entries(now)) {
    const was = record[path];
    if (page.words === was.words) {
      assert.equal(page.day, was.day, `${path}: its date changed and its words did not`);
    } else {
      assert.notEqual(
        page.day,
        was.day,
        `${path}: it says something new under its former date. Set its day in SITEMAP`,
      );
      assert.fail(`${path}: its words changed. Run node apps/site/scripts/lock-pages.mjs to record them`);
    }
  }
});

const words = (body) => main(body).split(" ").length;
const h2s = (body) => [...body.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) => strip(m[1]));
const PROTOCOL_PARTS = [
  "The handshake: two devices agreeing on a key",
  "The ratchet: keys that keep changing",
  "The wire format",
];

test("the protocol has a page of its own, and the security page stays one a person can read through", async () => {
  const res = await worker.fetch(new Request(`${ORIGIN}/protocol`));
  assert.equal(res.status, 200);
  const protocol = await res.text();
  assert.match(protocol, /<link rel="canonical" href="https:\/\/frncaa\.com\/protocol">/);
  assert.match(protocol, /<h1>The Frncaa protocol, byte by byte<\/h1>/);
  for (const part of PROTOCOL_PARTS) assert.ok(h2s(protocol).includes(part), `/protocol lost "${part}"`);
  assert.match(await text("/sitemap.xml"), /<loc>https:\/\/frncaa\.com\/protocol<\/loc>/);

  const security = await text("/security");
  for (const part of PROTOCOL_PARTS) assert.ok(!h2s(security).includes(part), `/security still carries "${part}"`);
  assert.match(security, /<a href="\/protocol">/);
  assert.ok(words(security) < 2500, `/security runs to ${words(security)} words`);
});

test("a link to the protocol goes to its page, and the former addresses still arrive", async () => {
  const moved = await worker.fetch(new Request(`${ORIGIN}/crypto`), { redirect: "manual" });
  assert.equal(moved.headers.get("location"), "/protocol");
  for (const path of [...Object.keys(locked()), "/llms.txt"]) {
    assert.doesNotMatch(
      await text(path),
      /\/security#(?:protocol|hqc)/,
      `${path} links into the security page for the protocol`,
    );
  }
  // A link someone kept to /security#protocol lands on the lines that point to the new page.
  assert.match(await text("/security"), /<section class="block" id="protocol">/);
  assert.match(await text("/protocol"), /<h3 id="hqc">/);
});

test("the replay of a conversation's frames opens the protocol page, and is not on the home page", async () => {
  const protocol = await text("/protocol");
  assert.ok(protocol.includes('id="trace"'));
  assert.ok(
    protocol.indexOf('id="trace"') < protocol.indexOf("what it is built from"),
    "the replay comes before the write-up",
  );
  assert.match(protocol, /<script src="\/live\.js" defer><\/script>/);
  assert.ok(!(await text("/")).includes('id="trace"'));
});

test("the home page is six parts: the claim, the app, the protection, the promises, the questions, the download", async () => {
  const home = await text("/");
  assert.deepEqual(h2s(home), [
    "What the app does",
    "How it protects you",
    "Three promises",
    "Common questions",
    "Get Frncaa",
  ]);
  assert.ok(words(home) < 1100, `the home page runs to ${words(home)} words`);
  // The detail has pages of its own, and the home page sends a reader to each.
  for (const to of ["/security", "/protocol", "/open-source", "/donate", "/faq", "/compare"]) {
    assert.ok(
      main(home) && home.slice(home.indexOf("<main"), home.indexOf("<footer")).includes(`href="${to}"`),
      `no link to ${to}`,
    );
  }
});

test("the home page says a thing once", async () => {
  const home = await text("/");
  const body = home.slice(home.indexOf("<main"), home.indexOf("<footer"));
  assert.doesNotMatch(body, /<dl class="hud">/, "the hero carries no strip of algorithm names");
  assert.doesNotMatch(body, /<dl class="facts">/, "no table repeats what the page says in sentences");
  assert.doesNotMatch(body, /the monthly bill/, "the bill is on /donate");
  assert.equal((body.match(/<svg class="pv/g) ?? []).length, 0, "the protocol's figures are on /protocol");
  assert.match(strip(body), /built and run by one independent developer, Martin Rougeron/);
});
