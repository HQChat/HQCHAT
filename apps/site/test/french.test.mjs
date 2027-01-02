/**
 * The French pages: each one is French in its frame, names its English twin
 * (and the twin names it), and states the same facts as the English page.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://frncaa.com";

/** English page → its French twin. */
const TWINS = {
  "/": "/fr",
  "/security": "/fr/securite",
  "/open-source": "/fr/open-source",
  "/compare": "/fr/comparer",
  "/faq": "/fr/faq",
  "/post-quantum-messaging": "/fr/messagerie-post-quantique",
  "/messenger-without-phone-number": "/fr/messagerie-sans-numero-de-telephone",
  "/donate": "/fr/don",
};
const FRENCH = Object.values(TWINS);

const get = (path) => worker.fetch(new Request(`${ORIGIN}${path}`), {});
const text = async (path) => (await get(path)).text();
const strip = (html) =>
  html
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|\u00a0|\u202f/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const main = (body) => strip(body.slice(body.indexOf("<main"), body.indexOf("<footer")));
const footer = (body) => body.slice(body.indexOf("<footer"));
const count = (body, pattern) => (body.match(pattern) ?? []).length;
const alternates = (body) =>
  [...body.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g)].map((m) => `${m[1]} ${m[2]}`);

test("every French page is French in its frame", async () => {
  const sitemap = await text("/sitemap.xml");
  for (const path of FRENCH) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    const page = await res.text();
    assert.match(page, /^<!doctype html><html lang="fr">/, `${path}: its language`);
    assert.ok(page.includes('<meta property="og:locale" content="fr_FR">'), `${path}: its locale`);
    assert.ok(page.includes(`<link rel="canonical" href="${ORIGIN}${path}">`), `${path}: its own address`);
    assert.ok(page.includes('"inLanguage":"fr"'), `${path}: its structured data`);
    assert.ok(sitemap.includes(`<loc>${ORIGIN}${path}</loc>`), `${path} is not in the sitemap`);
    assert.match(page, /page modifiée pour la dernière fois le <time datetime="\d{4}-\d\d-\d\d">\d+ \S+ \d{4}<\/time>/);
    // Nothing the frame says is left in English.
    for (const english of [
      "skip to the page",
      "this page last changed on",
      "before you install",
      ">Get Frncaa<",
      "coming soon",
      "privacy policy<",
      ">security<",
    ]) {
      assert.ok(!page.includes(english), `${path} still says "${english}"`);
    }
    assert.equal(count(page, /<h1[ >]/g), 1, `${path}: one heading`);
  }
});

test("each pair names both languages, on both pages, and English is the default", async () => {
  for (const [en, fr] of Object.entries(TWINS)) {
    const wanted = [`en ${ORIGIN}${en}`, `fr ${ORIGIN}${fr}`, `x-default ${ORIGIN}${en}`];
    assert.deepEqual(alternates(await text(en)), wanted, en);
    assert.deepEqual(alternates(await text(fr)), wanted, fr);
  }
  // A page with one language names no other.
  for (const path of ["/protocol", "/privacy", "/about"]) assert.deepEqual(alternates(await text(path)), [], path);
});

test("a reader changes language from the page they are on", async () => {
  for (const [en, fr] of Object.entries(TWINS)) {
    assert.ok(
      footer(await text(en)).includes(`<a href="${fr}" hreflang="fr" lang="fr">`),
      `${en} does not offer ${fr}`,
    );
    assert.ok(
      footer(await text(fr)).includes(`<a href="${en}" hreflang="en" lang="en">`),
      `${fr} does not offer ${en}`,
    );
  }
  // From a page that has no French twin, the French front page.
  assert.ok(footer(await text("/protocol")).includes('<a href="/fr" hreflang="fr" lang="fr">'));
});

test("every link on a French page leads somewhere, and stays in French where French exists", async () => {
  const english = Object.keys(TWINS);
  for (const path of FRENCH) {
    const page = await text(path);
    const body = page.slice(page.indexOf("<body"));
    const frame = body.slice(0, body.indexOf("<footer")).replace(/<a href="[^"]+" hreflang="en"[^>]*>/g, "");
    const links = [...frame.matchAll(/<a [^>]*href="(\/[^"#]*)(?:#[^"]*)?"/g)].map((m) => m[1]);
    for (const to of new Set(links)) {
      if (to.startsWith("/download")) continue;
      const res = await get(to);
      assert.ok(res.status === 200 || res.status === 302, `${path} links ${to}, which answers ${res.status}`);
      assert.ok(!english.includes(to), `${path} sends a French reader to ${to}, which has a French page`);
    }
  }
});

test("the French pages state the same facts as the English ones", async () => {
  // The comparison: the same rows, and yes and no in the same cells.
  const marks = (body) => [...body.matchAll(/<td(?: class="(yes|no)")?>/g)].map((m) => m[1] ?? "-").join("");
  const table = (body) =>
    body.slice(body.indexOf('<table class="cmp">'), body.indexOf("</table>", body.indexOf('<table class="cmp">')));
  const [cmpEn, cmpFr] = [await text("/compare"), await text("/fr/comparer")];
  assert.equal(count(table(cmpFr), /<tr>/g), count(table(cmpEn), /<tr>/g));
  assert.equal(marks(table(cmpFr)), marks(table(cmpEn)));
  assert.match(main(cmpFr), /tel que nous comprenons chaque produit en décembre 2026/);

  // The questions: as many as in English, and each one marked up.
  const [faqEn, faqFr] = [await text("/faq"), await text("/fr/faq")];
  assert.equal(count(faqFr, /<h3>/g), count(faqEn, /<h3>/g));
  const asked = (body) =>
    JSON.parse(
      body.match(
        /<script type="application\/ld\+json">(\{"@context":"https:\/\/schema\.org","@type":"FAQPage"[\s\S]*?)<\/script>/,
      )[1],
    ).mainEntity.length;
  assert.equal(asked(faqFr), asked(faqEn));

  // Security: the same rows about the server, held and not held in the same order, and as many limits.
  const [secEn, secFr] = [await text("/security"), await text("/fr/securite")];
  const held = (body) => [...body.matchAll(/<td class="(yes|no)">(✓|✗)/g)].map((m) => m[2]).join("");
  assert.equal(held(secFr), held(secEn));
  assert.ok(held(secFr).length >= 8);
  assert.equal(count(secFr, /<div class="card warn">/g), count(secEn, /<div class="card warn">/g));

  // Post-quantum: the sizes are the specification's.
  const pq = main(await text("/fr/messagerie-post-quantique"));
  for (const size of ["7 237", "14 421", "1 184", "1 088", "1 568"]) assert.ok(pq.includes(size), `sizes: ${size}`);
  assert.match(pq, /mars 2025/);
  assert.match(pq, /août 2024/);

  // Donating: the same form, and the same bill.
  const [donEn, donFr] = [await text("/donate"), await text("/fr/don")];
  const form = (body) => body.match(/<form method="POST" action="([^"]+)">([\s\S]*?)<\/form>/);
  assert.equal(form(donFr)[1], form(donEn)[1]);
  assert.deepEqual(
    [...form(donFr)[2].matchAll(/value="([^"]+)"/g)].map((m) => m[1]),
    [...form(donEn)[2].matchAll(/value="([^"]+)"/g)].map((m) => m[1]),
  );
  const bill = main(donEn).match(/about \$(\d+) a month/)[1];
  assert.ok(main(donFr).includes(`environ ${bill} $ par mois`), "the monthly bill");
});

test("the French pages keep the site's candour, and say what is not in French", async () => {
  const home = main(await text("/fr"));
  assert.match(home, /aucun audit indépendant/i);
  assert.match(home, /pas un hybride/);
  assert.match(home, /aucune récupération/);
  assert.match(home, /pas d'appels, pas de messages vocaux/);
  // The app itself is in English, and a French reader is told before installing.
  assert.match(home, /L'application est en anglais/);
  assert.match(main(await text("/fr/faq")), /L'application est en anglais/);
  assert.match(
    main(await text("/fr/securite")),
    /Aucun test d'intrusion, aucun test de charge, aucune revue externe, aucun audit par un tiers/,
  );
  assert.match(
    main(await text("/fr/messagerie-sans-numero-de-telephone")),
    /si vous perdez le téléphone, le compte est perdu/i,
  );
  // The legal pages are in English, and their links say so.
  for (const path of FRENCH) assert.match(footer(await text(path)), /en anglais/, path);
  // No page offers in French what the site does not sell in English.
  for (const path of FRENCH) assert.doesNotMatch(await text(path), /abonnement payant|version payante|premium/i, path);
});

test("an untidy French address leads to its page", async () => {
  for (const [asked, page] of [
    ["/fr/", "/fr"],
    ["/FR/Securite", "/fr/securite"],
    ["/fr/faq/", "/fr/faq"],
  ]) {
    const res = await get(asked);
    assert.equal(res.status, 301, asked);
    assert.equal(res.headers.get("location"), page, asked);
  }
});

test("the download button on a French page leads a computer to the French list of platforms", async () => {
  assert.match(await text("/fr"), /href="\/download\?lang=fr"/);
  const from = (agent) =>
    worker.fetch(new Request(`${ORIGIN}/download?lang=fr`, { headers: { "user-agent": agent } }), {});
  assert.equal((await from("Mozilla/5.0 (X11; Linux x86_64)")).headers.get("location"), "/fr#get");
  assert.match(
    (await from("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)")).headers.get("location"),
    /^https:\/\/apps\.apple\.com\//,
  );
});

test("French punctuation never starts a line: a no-break space comes before it", async () => {
  for (const path of FRENCH) {
    const page = await text(path);
    // The words a reader sees: what sits between tags, less code and less a
    // feature's glyph, which is a drawing and not a sentence.
    const SKIPPED = /<(script|style|pre|code)\b[\s\S]*?<\/\1>|<span class="tile"[^>]*>[^<]*<\/span>|<[^>]+>|([^<]+)/g;
    const read = [...page.slice(page.indexOf("<body")).matchAll(SKIPPED)].map((m) => m[2] ?? "").join("");
    assert.doesNotMatch(read, /[ \n][;:?!»]/, `${path}: an ordinary space before punctuation`);
    assert.doesNotMatch(read, /«[ \n]/, `${path}: an ordinary space after «`);
    assert.match(read, /\u00a0[:;?]/, path);
  }
  // The English pages are untouched.
  assert.doesNotMatch(await text("/security"), /\u00a0[:;?]/);
});

test("the figures on French pages are labelled in French", async () => {
  const labels = (page) => [...page.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
  const found = labels(await text("/fr/securite"));
  assert.ok(found.includes("vous") && found.includes("serveur") && found.includes("reste fermé"));
  for (const path of FRENCH) {
    for (const english of [
      "you",
      "them",
      "server",
      "no key",
      "opened",
      "it has",
      "a phone number",
      "hybrid",
      "calls",
    ]) {
      assert.ok(!labels(await text(path)).includes(english), `${path}: a figure still says "${english}"`);
    }
  }
  // What a screen reader is told of each figure is French too: none of the English descriptions is left.
  const told = (page) => [...page.matchAll(/<svg class="pv"[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]);
  for (const [en, fr] of Object.entries(TWINS)) {
    const english = told(await text(en));
    for (const label of told(await text(fr))) assert.ok(!english.includes(label), `${fr}: "${label}"`);
  }
});
