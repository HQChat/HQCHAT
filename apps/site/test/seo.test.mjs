/**
 * What a search engine, a link preview and a language model get from the site.
 *
 * site.test.mjs holds the copy to the truth; these hold the pages to the
 * things that decide whether anyone finds them: a title and a heading that say
 * what the app is, an outline a crawler can follow, an image for a shared
 * link, structured data that matches the visible text, and a summary for AI
 * assistants.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://frncaa.com";
const REPO_URL = "https://github.com/LigneLibre/Frncaa";
const get = (path) => worker.fetch(new Request(`${ORIGIN}${path}`));
const text = async (path) => (await get(path)).text();
const PAGES = [
  "/",
  "/security",
  "/protocol",
  "/open-source",
  "/compare",
  "/faq",
  "/post-quantum-messaging",
  "/messenger-without-phone-number",
  "/signal-alternative",
  "/hqc",
  "/harvest-now-decrypt-later",
  "/donate",
  "/support",
  "/assurance",
  "/numbers",
  "/about",
  "/changelog",
  "/press",
  "/fr",
  "/fr/securite",
  "/fr/open-source",
  "/fr/comparer",
  "/fr/faq",
  "/fr/messagerie-post-quantique",
  "/fr/messagerie-sans-numero-de-telephone",
  "/fr/don",
  "/privacy",
  "/terms",
  "/eula",
  "/legal",
  "/law-enforcement",
];

/** The text of some markup. Tags are removed until none is left, so removing one cannot leave another behind. */
function strip(markup) {
  let text = markup;
  let before;
  do {
    before = text;
    text = text.replace(/<[^>]+>/g, "");
  } while (text !== before);
  return text.replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}
const headings = (body) =>
  [...body.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => ({ level: Number(m[1]), text: strip(m[2]) }));
const meta = (body, name) => body.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1];
const ldBlocks = (body) =>
  [...body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

test("the home page says what Frncaa is, in the title, the heading and the description", async () => {
  const body = await text("/");
  const title = body.match(/<title>([^<]+)<\/title>/)[1];
  const h1 = headings(body).find((h) => h.level === 1).text;
  const desc = meta(body, "description");
  // The words people search for, in the three places a result is built from.
  for (const [where, value] of [
    ["title", title],
    ["h1", h1],
  ]) {
    assert.match(value, /open-source/i, `the ${where} must say open-source`);
    assert.match(value, /post-quantum/i, `the ${where} must say post-quantum`);
    assert.match(value, /messenger/i, `the ${where} must say messenger`);
    assert.match(value, /no phone number/i, `the ${where} must say no phone number`);
  }
  assert.match(title, /^Frncaa\b/, "the title leads with the name");
  assert.match(desc, /Frncaa/);
  assert.match(desc, /end-to-end encrypted/i);
  assert.match(desc, /free/i);
});

test("titles and descriptions fit a search result", async () => {
  for (const path of PAGES) {
    const body = await text(path);
    const title = body.match(/<title>([^<]+)<\/title>/)[1];
    const desc = meta(body, "description");
    assert.ok(title.length <= 60, `${path}: the title is ${title.length} characters and would be cut`);
    assert.ok(desc.length >= 70 && desc.length <= 160, `${path}: the description is ${desc.length} characters`);
  }
});

test("every page has an outline: one h1, then sections, with no skipped level", async () => {
  for (const path of PAGES) {
    const found = headings(await text(path));
    assert.equal(found[0]?.level, 1, `${path}: the first heading must be the h1`);
    assert.ok(found.filter((h) => h.level === 2).length >= 2, `${path}: a page needs sections a crawler can see`);
    let last = 1;
    for (const h of found) {
      assert.ok(h.level <= last + 1, `${path}: "${h.text}" jumps from h${last} to h${h.level}`);
      last = h.level;
    }
  }
});

test("the home page explains the app, the protection and the promises, and answers the first questions", async () => {
  const found = headings(await text("/"))
    .filter((h) => h.level === 2)
    .map((h) => h.text);
  for (const section of [
    "What the app does",
    "How it protects you",
    "Three promises",
    "Common questions",
    "Get Frncaa",
  ]) {
    assert.ok(found.includes(section), `the home page lost its "${section}" section`);
  }
});

test("the three promises are the three that were made", async () => {
  const body = await text("/");
  const section = body.slice(body.indexOf('id="promises"'), body.indexOf('id="questions"'));
  const vows = headings(section)
    .filter((h) => h.level === 3)
    .map((h) => h.text);
  assert.deepEqual(vows, ["Frncaa stays free", "No phone number, no email, no tracking", "The code stays public"]);
  assert.match(section, /no ads, no in-app purchases and no paid tier/i);
  assert.match(section, /never ask for a phone number or an email address/i);
  assert.match(section, /never sell your\s+data/i);
  assert.match(section, /stays open source under AGPL-3\.0/i);
  // A promise is dated, so it can be held.
  assert.match(section, /promised on \d{1,2} \w+ \d{4}/);
});

test("the repository is one click from every page, and prominent on the home page", async () => {
  for (const path of PAGES) {
    const body = await text(path);
    const bar = body.slice(body.indexOf('<header class="bar">'), body.indexOf("</header>"));
    assert.ok(bar.includes(`href="${REPO_URL}"`), `${path}: the header must link the repository`);
  }
  const home = await text("/");
  const hero = home.slice(home.indexOf('<section class="hero">'), home.indexOf("</section>"));
  assert.ok(hero.includes(`href="${REPO_URL}"`), "the hero must link the repository");
});

test("open source is said with its limit: the apps are readable, not redistributable", async () => {
  // LICENSING.md: the server, core and infrastructure are AGPL-3.0; the apps are
  // PolyForm Strict. Wherever a page calls the project open source, it says
  // what that covers.
  // The home page says it in the promise that the code stays public.
  const home = await text("/");
  const section = home.slice(home.indexOf('id="promises"'), home.indexOf('id="questions"'));
  assert.match(section, /The apps' source stays published, and the server stays open source under AGPL-3\.0/);

  const page = await text("/open-source");
  assert.match(page, /AGPL-3\.0/);
  assert.match(page, /PolyForm Strict 1\.0\.0/);
  assert.match(page, /no\s+redistribution/i);
  for (const path of PAGES) {
    assert.doesNotMatch(
      await text(path),
      /(apps?|clients?) (is|are) (fully )?open[- ]source/i,
      `${path}: the apps are published, not open source`,
    );
  }
});

test("the FAQ's structured data is the FAQ on the page", async () => {
  const body = await text("/faq");
  const faq = ldBlocks(body).find((b) => b["@type"] === "FAQPage");
  assert.ok(faq, "the FAQ page must carry FAQPage structured data");
  const shown = headings(body)
    .filter((h) => h.level === 3)
    .map((h) => h.text);
  assert.ok(faq.mainEntity.length >= 15, "the FAQ should answer the questions people ask");
  assert.deepEqual(
    faq.mainEntity.map((q) => q.name),
    shown,
    "every question in the structured data is a question on the page, in order",
  );
  const visible = strip(body);
  for (const q of faq.mainEntity) {
    assert.equal(q.acceptedAnswer["@type"], "Answer");
    assert.doesNotMatch(q.acceptedAnswer.text, /<|&[a-z]+;/, `"${q.name}": the answer text must be plain`);
    assert.ok(visible.includes(q.acceptedAnswer.text), `"${q.name}": the answer is not the one on the page`);
  }
});

test("the home page's structured data names the app, its author and its source", async () => {
  const [data] = ldBlocks(await text("/"));
  const types = data["@graph"].map((n) => n["@type"]);
  assert.deepEqual(types, ["WebPage", "WebSite", "Person", "MobileApplication", "SoftwareSourceCode"]);
  const app = data["@graph"][3];
  assert.ok(
    app.sameAs.some((url) => url === REPO_URL),
    "the app is tied to its repository",
  );
  assert.equal(app.image, `${ORIGIN}/og.png`);
  const code = data["@graph"][4];
  assert.equal(code.codeRepository, REPO_URL);
  assert.match(code.license, /agpl-3\.0/);
});

test("the card image, the icon and the touch icon are real images", async () => {
  const png = [0x89, 0x50, 0x4e, 0x47];
  for (const path of ["/og.png", "/apple-touch-icon.png"]) {
    const res = await get(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], png, `${path} is not a PNG`);
    // Width and height sit at bytes 16 to 23 of a PNG.
    const view = new DataView(bytes.buffer);
    const size = [view.getUint32(16), view.getUint32(20)];
    assert.deepEqual(size, path === "/og.png" ? [1200, 630] : [180, 180], `${path} has the wrong size`);
  }
  const icon = await get("/favicon.svg");
  assert.match(icon.headers.get("content-type"), /^image\/svg\+xml/);
  assert.match(await icon.text(), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  for (const path of PAGES) {
    const body = await text(path);
    assert.match(body, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/, `${path}: no icon`);
    assert.match(body, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/, `${path}: no touch icon`);
  }
  // The CSP admits the site's own images and no other host.
  const csp = (await get("/")).headers.get("content-security-policy");
  assert.match(csp, /img-src 'self' data:(;|$)/);
});

test("the logo is in every header: the mark, with no tile behind it, and the wordmark, linking home", async () => {
  for (const path of PAGES) {
    const body = await text(path);
    const bar = body.slice(body.indexOf('<header class="bar">'), body.indexOf("</header>"));
    // A French page's logo leads to the French front page.
    const home =
      path === "/fr" || path.startsWith("/fr/")
        ? 'href="\\/fr" aria-label="Accueil de Frncaa"'
        : 'href="\\/" aria-label="Frncaa home"';
    assert.match(
      bar,
      new RegExp(
        `<a class="logo" ${home}><svg class="mark" [^>]*aria-hidden="true"[^>]*>(<rect [^>]*\\/>){26}<\\/svg><span class="word"><b>frncaa<\\/b><\\/span><\\/a>`,
      ),
      `${path}: the header lost the logo`,
    );
  }
});

test("the fonts are served from this host, and nothing else is admitted", async () => {
  for (const path of ["/fonts/inter.woff2", "/fonts/mono.woff2"]) {
    const res = await get(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "font/woff2");
    assert.match(res.headers.get("cache-control"), /max-age=\d+/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "wOF2", `${path} is not a WOFF2 font`);
    // A whole family would be megabytes; these are cut down to Latin.
    assert.ok(bytes.length < 80_000, `${path} is ${bytes.length} bytes: subset it`);
  }
  const home = await text("/");
  assert.match(home, /@font-face\{font-family:"Inter"; src:url\(\/fonts\/inter\.woff2\) format\("woff2"\)/);
  assert.match(home, /@font-face\{font-family:"JetBrains Mono"; src:url\(\/fonts\/mono\.woff2\) format\("woff2"\)/);
  assert.match(home, /font-display:swap/, "text must show before the font arrives");
  assert.doesNotMatch(home, /fonts\.googleapis|fonts\.gstatic|use\.typekit/, "no font service");
  const csp = (await get("/")).headers.get("content-security-policy");
  assert.match(csp, /font-src 'self'(;|$)/);
});

test("the app's screens are real images, sized, described, and not all loaded at once", async () => {
  for (const name of ["chats", "conversation", "contact"]) {
    const res = await get(`/shots/${name}.webp`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/webp");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const tag = (from) => String.fromCharCode(...bytes.slice(from, from + 4));
    assert.deepEqual([tag(0), tag(8)], ["RIFF", "WEBP"], `${name} is not a WebP image`);
    assert.ok(bytes.length < 60_000, `${name} is ${bytes.length} bytes: a phone on mobile data pays for it`);
  }
  const shots = [];
  for (const path of ["/", "/protocol"]) {
    shots.push(...[...(await text(path)).matchAll(/<img src="\/shots\/[a-z]+\.webp"[^>]*>/g)].map((m) => m[0]));
  }
  assert.equal(shots.length, 2);
  for (const img of shots) {
    // Width and height keep the page from jumping when the image arrives.
    assert.match(img, /width="570" height="1240"/);
    assert.match(img, /alt="[^"]{30,}"/, "a screen needs a description");
  }
  // Each sits below its page's first screen, so neither is fetched until it is near.
  assert.equal(shots.filter((img) => img.includes('loading="lazy"')).length, 2);
});

test("llms.txt summarises the site for a language model, and links what it summarises", async () => {
  const res = await get("/llms.txt");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  const body = await res.text();
  assert.match(body, /^# Frncaa\n\n> /, "the convention: a title, then a one-paragraph summary");
  for (const path of ["/", "/security", "/open-source", "/compare", "/faq", "/privacy"]) {
    assert.ok(body.includes(`(${ORIGIN}${path})`), `llms.txt must link ${path}`);
  }
  assert.ok(body.includes(`(${REPO_URL})`), "llms.txt must link the repository");
  // The unflattering facts are in it too: an answer built from this file must
  // not be more favourable than the site.
  assert.match(body, /no independent security audit/i);
  assert.match(body, /Not a hybrid/i);
  assert.match(body, /PolyForm Strict/);
  assert.doesNotMatch(body, /<[a-z]/i, "markdown, not markup");
});

test("robots.txt turns no crawler away from the pages", async () => {
  const body = await text("/robots.txt");
  const agents = [...body.matchAll(/^User-agent: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(agents, ["*"], "one policy for every crawler, search and AI alike");
  assert.match(body, /^Allow: \/$/m);
  for (const path of PAGES.slice(1)) {
    assert.doesNotMatch(body, new RegExp(`^Disallow: ${path}$`, "m"), `${path} must stay crawlable`);
  }
});

test("pages may be cached briefly; the announcement editor and the 404 never", async () => {
  for (const path of PAGES) {
    assert.equal((await get(path)).headers.get("cache-control"), "public, max-age=300", path);
  }
  for (const path of ["/announcement/edit", "/nope"]) {
    const cache = (await get(path)).headers.get("cache-control");
    assert.ok(cache === null || /no-store/.test(cache), `${path} must not be cached, got ${cache}`);
  }
});

test("pages link each other: nothing indexable is reachable only from the sitemap", async () => {
  const linked = new Set();
  for (const path of PAGES) {
    for (const m of (await text(path)).matchAll(/href="(\/[a-z/-]*)"/g)) linked.add(m[1]);
  }
  for (const path of PAGES) assert.ok(linked.has(path), `no page links to ${path}`);
  // The Android preview is for invited testers until the Play listing exists.
  assert.ok(!linked.has("/android"), "the Android preview stays unlisted");
});

test("the comparison names where Frncaa is weaker", async () => {
  const body = await text("/compare");
  for (const product of ["Signal", "WhatsApp", "Telegram", "iMessage", "SimpleX"]) {
    assert.match(body, new RegExp(`<th>${product}</th>`), `${product} is missing from the table`);
  }
  const row = (label) => body.match(new RegExp(`<th scope="row">${label}</th>\\s*<td[^>]*>([^<]+)</td>`))?.[1];
  assert.match(row("Group chats"), /^yes, up to 32 people$/, "a group's limit is said where groups are claimed");
  assert.equal(row("Voice and video calls"), "no");
  assert.equal(row("Independent security audit"), "no");
  assert.match(row("Post-quantum key agreement"), /alone/, "the table must say HQC-256 is not a hybrid");
  assert.match(body, /When another messenger is the better choice/);
  // What it says of other products is dated, and corrections are asked for.
  assert.match(body, /as we understand each product in \w+ \d{4}/);
});

test("each page says what it is in the words people search with", async () => {
  // One natural sentence a page, in its own voice. A rewrite that drops the
  // phrase drops the page from the searches that would have found it.
  const said = {
    "/": [/end-to-end encrypted chat app/, /without a phone number/, /quantum-resistant or quantum-safe encryption/],
    "/security": [
      /end-to-end encrypted \(E2EE\)/,
      /quantum-resistant or quantum-safe cryptography/,
      /code-based cryptography/,
      /forward secrecy/,
      /harvest now, decrypt later/,
      /double ratchet/,
    ],
    "/open-source": [/open-source encrypted messenger/, /self-host/],
    "/compare": [/Signal alternative/, /WhatsApp alternative/, /secure messaging app/],
    "/faq": [/post-quantum encrypted messenger/],
    "/post-quantum-messaging": [
      /post-quantum messenger/,
      /post-quantum cryptography \(PQC\)/,
      /PQC messenger/,
      /quantum-resistant messaging app/,
      /quantum-safe chat/,
      /harvest now, decrypt later/,
      /key-encapsulation mechanism, or KEM/,
      /ML-KEM/,
    ],
    "/donate": [/free, open-source, private messenger/],
    "/support": [/end-to-end encrypted messenger for iPhone and iPad/],
  };
  for (const [path, phrases] of Object.entries(said)) {
    const body = (await text(path)).replace(/\s+/g, " ");
    const main = body.slice(body.indexOf("<main"));
    for (const phrase of phrases) assert.match(main, phrase, `${path} must say ${phrase}`);
  }
  // And machines that read llms.txt get the same vocabulary.
  assert.match(await text("/llms.txt"), /quantum-resistant, quantum-safe/);
});

test("every page says when it last changed: in view, in its structured data and in the sitemap", async () => {
  const sitemap = await text("/sitemap.xml");
  const days = new Map(
    [...sitemap.matchAll(/<loc>https:\/\/frncaa\.com([^<]*)<\/loc><lastmod>([^<]+)<\/lastmod>/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  assert.deepEqual([...days.keys()].sort(), [...PAGES].sort(), "the sitemap lists the indexable pages, and only them");
  for (const path of PAGES) {
    const body = await text(path);
    const day = days.get(path);
    const nodes = ldBlocks(body).flatMap((block) => block["@graph"] ?? [block]);
    const self = nodes.find((node) => node["@type"] === "WebPage");
    assert.equal(self?.dateModified, day, `${path}: dateModified must be the sitemap's date`);
    // The legal pages print their own date under the heading; every other page carries the line at its foot.
    const shown = body.match(/<time datetime="(\d{4}-\d{2}-\d{2})">/)?.[1];
    assert.ok(shown === day || />last updated:/.test(body), `${path}: the date a reader sees must be ${day}`);
  }
});

test("security.txt says where to report a vulnerability, and has not run out", async () => {
  const res = await get("/.well-known/security.txt");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  const body = await res.text();
  assert.match(body, /^Contact: https:\/\/github\.com\/LigneLibre\/Frncaa\/security\/advisories\/new$/m);
  assert.match(body, /^Contact: mailto:\S+@\S+$/m);
  assert.match(body, /^Canonical: https:\/\/frncaa\.com\/\.well-known\/security\.txt$/m);
  const expires = Date.parse(body.match(/^Expires: (.+)$/m)[1]);
  const month = 30 * 24 * 3600 * 1000;
  // RFC 9116: an expiry is required and should be less than a year away. This
  // fails a month before the date, which is the reminder to move it forward.
  assert.ok(expires - Date.now() > month, "security.txt runs out within a month: move Expires forward");
  assert.ok(expires - Date.now() < 13 * month, "security.txt must expire within about a year");
});

test("/favicon.ico is a real icon, for what asks for it whatever the page says", async () => {
  const res = await get("/favicon.ico");
  assert.equal(res.headers.get("content-type"), "image/x-icon");
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0, 0, 1, 0], "the ICO signature");
  assert.match(await text("/"), /<link rel="icon" href="\/favicon\.ico" sizes="32x32">/);
});

test("llms-full.txt is the summary plus every answer on the site, as text", async () => {
  const res = await get("/llms-full.txt");
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  const body = await res.text();
  assert.ok(body.startsWith(await text("/llms.txt")), "it begins with llms.txt, word for word");
  assert.ok((await text("/llms.txt")).includes(`(${ORIGIN}/llms-full.txt)`), "llms.txt links it");
  const faq = ldBlocks(await text("/faq")).find((block) => block["@type"] === "FAQPage");
  const pq = ldBlocks(await text("/post-quantum-messaging")).find((block) => block["@type"] === "FAQPage");
  for (const question of [...faq.mainEntity, ...pq.mainEntity]) {
    assert.ok(body.includes(`### ${question.name}\n\n${question.acceptedAnswer.text}`), `missing: ${question.name}`);
  }
  assert.doesNotMatch(body, /<[a-z]/i, "text, not markup");
});

test("the IndexNow key is served from the site it speaks for", async () => {
  // IndexNow accepts a notice for a host only when that host serves the key
  // at /<key>.txt, with the key as the whole of the file.
  const key = "0dbb7afdbcc067fa4b9d9a0257768c40";
  const res = await get(`/${key}.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  assert.equal(await res.text(), key);
});

test("the post-quantum page teaches the subject and keeps Frncaa's limits in it", async () => {
  const body = (await text("/post-quantum-messaging")).replace(/\s+/g, " ");
  const main = strip(body.slice(body.indexOf("<main")));
  // What it says of Frncaa is what the rest of the site says, unflattering parts included.
  assert.match(main, /HQC-256 with no classical algorithm beside it/);
  assert.match(main, /if HQC were broken, Frncaa's message layer would be too/);
  assert.match(main, /no independent security audit/);
  assert.match(main, /Neither algorithm is proven unbreakable/);
  assert.match(main, /taken on trust unless you compare safety numbers/);
  // Never the claims the project does not make.
  assert.doesNotMatch(main, /quantum-proof|military-grade|zero-knowledge|no metadata|audited by/i);
  // What it says of other messengers is what the comparison says.
  const compare = (await text("/compare")).replace(/\s+/g, " ");
  for (const [product, claim] of [
    ["Signal", "yes, hybrid"],
    ["iMessage", "yes, hybrid"],
    ["SimpleX", "yes, hybrid"],
    ["WhatsApp", "not announced"],
    ["Telegram", "no"],
  ]) {
    assert.match(body, new RegExp(`<th scope="row">${product}</th><td>${claim}</td>`), `${product}: ${claim}`);
  }
  assert.match(
    compare,
    /yes, HQC-256 alone<\/td><td>yes, hybrid<\/td><td>not announced<\/td><td class="no">no<\/td>\s*<td>yes, hybrid<\/td><td>yes, hybrid<\/td>/,
  );
  // Its questions are the questions in its structured data.
  const faq = ldBlocks(body).find((block) => block["@type"] === "FAQPage");
  const shown = headings(body)
    .filter((h) => h.level === 3)
    .map((h) => h.text);
  assert.deepEqual(
    faq.mainEntity.map((q) => q.name),
    shown,
  );
});
