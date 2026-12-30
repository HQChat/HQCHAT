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
    const french = path === "/fr" || path.startsWith("/fr/");
    assert.match(
      footer,
      french ? /Elle s'appelait hqChat jusqu'en décembre 2026\./ : /Called hqChat until December 2026\./,
      path,
    );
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

const footer = (body) => body.slice(body.indexOf("<footer"), body.indexOf("</footer>"));
const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";

test("the project has pages for who runs it, what changed and what the press needs", async () => {
  const sitemap = await text("/sitemap.xml");
  const home = await text("/");
  for (const [path, heading] of [
    ["/about", "Who is behind Frncaa"],
    ["/changelog", "What changed, and what is next"],
    ["/press", "Frncaa for the press"],
  ]) {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`));
    assert.equal(res.status, 200, path);
    assert.match(await res.text(), new RegExp(`<h1>${heading}</h1>`), path);
    assert.ok(sitemap.includes(`<loc>${ORIGIN}${path}</loc>`), `${path} is not in the sitemap`);
    assert.ok(footer(home).includes(`href="${path}"`), `the footer does not link ${path}`);
  }
});

test("the about page says who, and what stands if that person stops", async () => {
  const about = await text("/about");
  const said = main(about);
  assert.match(said, /Martin Rougeron/);
  assert.match(said, /one person/);
  assert.match(said, /in France/);
  assert.ok(h2s(about).includes("If the developer stops"));
  const part = about.slice(about.indexOf('id="stops"'), about.indexOf('id="money"'));
  assert.match(strip(part), /depends on one person/, "the risk is said plainly");
  assert.match(strip(part), /AGPL-3\.0/);
  assert.match(strip(part), /run (?:a|your own) server/);
  // The home page's sentence about who builds the app leads here.
  assert.match(await text("/"), /<a href="\/about">one independent developer, Martin Rougeron<\/a>/);
});

test("the changelog is dated, newest first, and the roadmap promises no date", async () => {
  const page = await text("/changelog");
  const log = page.slice(page.indexOf('id="changed"'), page.indexOf("</ol>"));
  const days = [...log.matchAll(/<time datetime="(\d{4}-\d{2}-\d{2})">/g)].map((m) => m[1]);
  assert.ok(days.length >= 6, "the releases since the first");
  assert.deepEqual(days, [...days].sort().reverse(), "newest first");
  assert.equal(days.at(-1), "2026-09-16", "it starts with the first release on the App Store");
  for (const day of days) assert.ok(!Number.isNaN(Date.parse(day)) && day <= locked()["/changelog"].day, day);

  const next = strip(page.slice(page.indexOf('id="next"'), page.indexOf('id="changed"')));
  assert.match(next, /Android/);
  // Group chats shipped in 4.0.0: they are in what changed, and off the roadmap.
  assert.doesNotMatch(next, /[Gg]roup/);
  assert.match(strip(log), /Group chats Version 4\.0\.0/);
  assert.match(next, /independent (?:security )?audit/);
  assert.doesNotMatch(
    next,
    new RegExp(`\\b(?:${MONTHS}|20\\d\\d|Q[1-4])\\b`),
    "a roadmap with dates is a list of promises to break",
  );
});

test("the press page gives the name, how to say it, and files to use", async () => {
  const press = await text("/press");
  const said = main(press);
  assert.match(said, /said “Franca”/);
  assert.match(said, /hqChat until December 2026/);
  assert.match(said, /16 September 2026/);
  for (const file of [
    "/favicon.svg",
    "/apple-touch-icon.png",
    "/og.png",
    "/shots/chats.webp",
    "/shots/conversation.webp",
  ]) {
    assert.ok(press.includes(`href="${file}"`), `no link to ${file}`);
    assert.equal((await worker.fetch(new Request(`${ORIGIN}${file}`))).status, 200, file);
  }
  assert.match(press, /href="mailto:[^"]+"/);
});

test("the association is not named before it exists", async () => {
  for (const path of [...Object.keys(locked()), "/llms.txt", "/llms-full.txt"]) {
    assert.doesNotMatch(await text(path), /Ligne libre/i, path);
  }
});

test("the assurance page says what was checked, by what, and that no outsider has audited it", async () => {
  const { readdirSync, existsSync } = await import("node:fs");
  const repo = (path) => new URL(`../../../${path}`, import.meta.url);
  const page = await text("/assurance");
  const said = main(page);
  assert.match(page, /<h1>What has been checked, and by whom<\/h1>/);
  assert.match(said, /No independent party has audited Frncaa/);
  assert.match(said, /No penetration test/);

  // The counts are the repository's: one expected result for each model.
  for (const [tool, name] of [
    ["proverif", "ProVerif"],
    ["cryptoverif", "CryptoVerif"],
  ]) {
    const models = readdirSync(repo(`formal/${tool}/expected`)).filter((file) => file.endsWith(".txt")).length;
    assert.match(said, new RegExp(`${models} ${name} models`), `${name}: the repository holds ${models}`);
  }
  // What it points at is there to be read.
  for (const file of ["formal/README.md", "docs/pentest-scope.md", "SECURITY.md"]) {
    assert.ok(existsSync(repo(file)), file);
    assert.ok(page.includes(`href="${REPO_URL}/blob/main/${file}"`), `no link to ${file}`);
  }
  // The proofs' own limits, and what they found, are on the page.
  assert.ok(h2s(page).includes("What the models found"));
  assert.ok(h2s(page).includes("What is still open"));
  assert.match(said, /a proof about a model is not a proof about the code/);
  assert.match(said, /none has been commissioned/i);
  // No figure is given for an audit that nobody has quoted.
  assert.doesNotMatch(said, /[$€£]\s?\d|\d\s?(?:k\b|EUR|USD|euros|dollars)/, "an audit's price is not known");

  assert.match(await text("/sitemap.xml"), /<loc>https:\/\/frncaa\.com\/assurance<\/loc>/);
  assert.ok(footer(page).includes('href="/assurance"'));
  assert.match(await text("/security"), /href="\/assurance"/);
  assert.match(await text("/"), /href="\/assurance"/);
});

test("the numbers page gives the figures there are, and names the ones that are not published", async () => {
  const page = await text("/numbers");
  const said = main(page);
  assert.match(page, /<h1>Frncaa in numbers<\/h1>/);
  assert.match(said, /16 September 2026/);
  assert.match(said, /25 machine-checked models/);
  assert.match(said, /no independent audit/i);
  assert.match(said, /About \$\d+ a month/);
  // What a funder asks for and the project does not publish yet is said, not left out.
  const missing = strip(page.slice(page.indexOf('id="missing"'), page.indexOf("<footer")));
  for (const figure of ["accounts", "donations received", "uptime"]) assert.ok(missing.includes(figure), figure);
  assert.match(await text("/sitemap.xml"), /<loc>https:\/\/frncaa\.com\/numbers<\/loc>/);
  assert.ok(footer(page).includes('href="/numbers"'));
  // The privacy policy says where the count is shown.
  assert.match(main(await text("/privacy")), /The "people online" line on the numbers page/);
});

const QUESTION_PAGES = {
  "/messenger-without-phone-number": "A messenger without a phone number",
  "/signal-alternative": "Frncaa as a Signal alternative",
  "/hqc": "HQC, explained",
  "/harvest-now-decrypt-later": "Harvest now, decrypt later",
};
const ldOf = (body) =>
  [...body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

test("four pages each answer one question a person searches for", async () => {
  const sitemap = await text("/sitemap.xml");
  for (const [path, heading] of Object.entries(QUESTION_PAGES)) {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`));
    assert.equal(res.status, 200, path);
    const page = await res.text();
    assert.ok(page.includes(`<h1>${heading}</h1>`), `${path}: its heading`);
    assert.ok(sitemap.includes(`<loc>${ORIGIN}${path}</loc>`), `${path} is not in the sitemap`);
    assert.ok(footer(page).includes(`href="${path}"`), `the footer does not link ${path}`);
    const count = words(page);
    assert.ok(count >= 300 && count <= 900, `${path} runs to ${count} words: one question, answered, and no more`);
    // Its short answers are marked up as questions, and every marked-up answer is on the page.
    const faq = ldOf(page).find((block) => block["@type"] === "FAQPage");
    assert.ok(faq?.mainEntity.length >= 2, `${path}: its questions`);
    const shown = [...page.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]);
    for (const item of faq.mainEntity) assert.ok(shown.includes(item.name), `${path}: "${item.name}" is not in view`);
    // It ends where a reader can act: the download.
    assert.ok(
      page.includes('class="group get"') || page.includes('href="/download"'),
      `${path}: no way to get the app`,
    );
  }
});

test("the question pages keep the site's candour", async () => {
  const signal = main(await text("/signal-alternative"));
  assert.match(signal, /Signal is the messenger most people should use/);
  assert.match(signal, /no independent audit/);
  assert.match(signal, /as we understand each product in December 2026/);
  const number = main(await text("/messenger-without-phone-number"));
  assert.match(number, /as we understand each product in December 2026/);
  assert.match(number, /if you lose the phone,? the account is gone/i);

  // HQC's sizes are the specification's.
  const { readFileSync } = await import("node:fs");
  const spec = readFileSync(new URL("../../../docs/architecture/e2ee-protocol.md", import.meta.url), "utf8");
  const hqc = main(await text("/hqc"));
  for (const size of ["7,237", "14,421"]) {
    assert.ok(hqc.includes(size), `/hqc does not state ${size}`);
    assert.ok(spec.includes(size), `the spec does not state ${size}`);
  }
  assert.match(hqc, /not a hybrid/);
  assert.match(hqc, /selected (?:it )?for standardisation in March 2025/);

  const harvest = main(await text("/harvest-now-decrypt-later"));
  assert.match(harvest, /does nothing for what was recorded before/);
  assert.match(harvest, /Who talks to whom, and when, is not hidden/);
});

test("the pages that explain a subject send a reader to the page that answers its question", async () => {
  assert.match(await text("/post-quantum-messaging"), /href="\/harvest-now-decrypt-later"/);
  assert.match(await text("/post-quantum-messaging"), /href="\/hqc"/);
  assert.match(await text("/compare"), /href="\/signal-alternative"/);
  assert.match(await text("/compare"), /href="\/messenger-without-phone-number"/);
});
