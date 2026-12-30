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

test("the clone example lists the folder git makes, which is named after the repository", async () => {
  const home = await text("/");
  const folder = REPO_URL.split("/").pop();
  assert.match(home, new RegExp(`git clone ${REPO_URL}\\n<b>\\$</b> ls ${folder}\\n`));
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
