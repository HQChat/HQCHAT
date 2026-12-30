#!/usr/bin/env node
/**
 * Holds each page's date to its words. test/pages.lock.json records, for every
 * page in the sitemap, the day the site gives it and a hash of what it says;
 * test/copy.test.mjs fails when a page's words differ from the record. This
 * script writes the record again, and refuses a page whose words changed while
 * its day did not, unless that day is today: set the day in SITEMAP
 * (src/index.js) first.
 *
 *   node apps/site/scripts/lock-pages.mjs          writes test/pages.lock.json
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";

const ORIGIN = "https://frncaa.com";
export const LOCK_FILE = fileURLToPath(new URL("../test/pages.lock.json", import.meta.url));

const get = async (path) => (await worker.fetch(new Request(`${ORIGIN}${path}`))).text();

/**
 * What a page says: the text of its `<main>`, without the lines that are not its words (the date itself, and the
 * count of people online, which the server supplies).
 */
export function words(body) {
  // The footer is the same on every page and is not what a page says.
  const main = body.slice(body.indexOf("<main"), body.indexOf("<footer"));
  let text = main
    .replace(/<p class="(?:stamp|updated|note online)"[^>]*>[\s\S]*?<\/p>/g, " ")
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/g, " ");
  let before;
  do {
    before = text;
    text = text.replace(/<[^>]+>/g, " ");
  } while (text !== before);
  return text.replace(/\s+/g, " ").trim();
}

/** Every page of the sitemap as `{ path: { day, words } }`, `words` being a hash. */
export async function pages() {
  const sitemap = await get("/sitemap.xml");
  const listed = [...sitemap.matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)];
  const out = {};
  for (const [, loc, day] of listed) {
    const path = loc.slice(ORIGIN.length) || "/";
    out[path] = {
      day,
      words: createHash("sha256")
        .update(words(await get(path)))
        .digest("hex")
        .slice(0, 16),
    };
  }
  return out;
}

export const locked = () => JSON.parse(readFileSync(LOCK_FILE, "utf8"));

async function write() {
  let before = {};
  try {
    before = locked();
  } catch {
    // No record yet: every page is recorded as it stands.
  }
  const now = await pages();
  // A page changed twice on one day keeps that day.
  const today = new Date().toLocaleDateString("sv-SE");
  const stale = Object.entries(now).filter(
    ([path, page]) =>
      before[path] && before[path].words !== page.words && before[path].day === page.day && page.day !== today,
  );
  if (stale.length) {
    console.error(
      `these pages say something new under an old date; set their day in SITEMAP first: ${stale.map(([path]) => path).join(" ")}`,
    );
    process.exit(1);
  }
  writeFileSync(LOCK_FILE, `${JSON.stringify(now, null, 2)}\n`);
  console.log(`recorded ${Object.keys(now).length} pages`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await write();
