/**
 * The front page's one script, /live.js, and the two sections it animates.
 *
 * The site ran no script at all until the hero needed to move. What that rule
 * protected still holds and is checked here: the script is this site's own,
 * it is on one page, it can reach nothing, and the page says everything
 * without it.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://hqchat.app";
const get = (path) => worker.fetch(new Request(`${ORIGIN}${path}`));
const text = async (path) => (await get(path)).text();
const SPEC = readFileSync(new URL("../../../docs/architecture/e2ee-protocol.md", import.meta.url), "utf8");

test("/live.js is served as a script, with the site's headers", async () => {
  const res = await get("/live.js");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/javascript/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("cache-control"), /max-age=\d+/);
  const body = await res.text();
  // A phone on mobile data pays for it before the page moves.
  assert.ok(body.length < 12_000, `the script is ${body.length} bytes`);
});

test("the script draws and does nothing else", async () => {
  const body = await text("/live.js");
  // Nothing that requests, stores, identifies or evaluates. The policy already
  // refuses the network (no connect-src); this keeps the source honest too.
  for (const banned of [
    "fetch(",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "sendBeacon",
    "import(",
    "eval(",
    "Function(",
    "document.cookie",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "navigator.",
    "location",
    "innerHTML",
    "document.write",
    "createElement",
    "http://",
    "https://",
  ]) {
    assert.ok(!body.includes(banned), `/live.js uses ${banned}`);
  }
  // Motion is the visitor's choice.
  assert.match(body, /prefers-reduced-motion/);
  // And it stops when nobody is looking.
  assert.match(body, /IntersectionObserver/);
  assert.match(body, /visibilitychange/);
});

test("the script is on the front page and on no other", async () => {
  assert.match(await text("/"), /<script src="\/live\.js" defer><\/script>/);
  for (const path of ["/security", "/crypto", "/faq", "/privacy", "/donate", "/report-abuse", "/android", "/nope"]) {
    assert.doesNotMatch(await text(path), /<script src=/, path);
  }
});

test("the page says everything without the script", async () => {
  const home = await text("/");
  // The hero's claim, download link and facts are plain HTML over an empty canvas.
  assert.match(home, /<canvas id="field" aria-hidden="true"><\/canvas>/);
  assert.match(home, /<dl class="hud">/);
  // Both scenes of the trace are printed in full; the script only paces them.
  const trace = home.slice(home.indexOf('id="trace"'), home.indexOf('id="about"'));
  assert.equal((trace.match(/<ol data-scene/g) ?? []).length, 2);
  assert.doesNotMatch(trace, / hidden\b/);
  for (const line of ["pad", "key", "seal", "frame", "send", "receipt", "keygen", "encaps", "root", "chain"]) {
    assert.match(trace, new RegExp(`<span class="k">${line}</span>`), line);
  }
  // It is labelled as a replay: nothing on this site watches anyone's messages.
  assert.match(trace, /a replay, nobody's traffic/);
});

test("the trace and the figures use the protocol's own names and numbers", async () => {
  const home = await text("/");
  // Derivation labels, quoted from the spec.
  for (const label of ["hqchat/v2/msg", "hqchat/v2/root"]) {
    assert.ok(home.includes(`"${label}"`), `the page does not show ${label}`);
    assert.ok(SPEC.includes(`"${label}"`), `the spec has no ${label}`);
  }
  // The frame, the padding class and the turn rule.
  assert.match(SPEC, /magic `HQCE`/);
  assert.match(SPEC, /\| 4 \| version \(4\)/);
  assert.match(home, /HQCE v4/);
  assert.match(SPEC, /256-byte classes/);
  assert.match(home, /256-byte class/);
  assert.match(SPEC, /carried 32 messages or\s+lived 15 minutes/);
  assert.match(home, /carried 32 messages or lived 15 minutes/);
  assert.match(SPEC, /about 21\.7 kB/);
  assert.match(home, /about 21\.7 kB more/);
  assert.match(SPEC, /512 medium-term prekeys/);
  assert.match(home, /one key a week, 512 weeks/);
  // HQC-256's sizes are the spec's.
  for (const size of ["7,237 B", "14,421 B"]) {
    assert.ok(home.includes(size), `the front page does not state ${size}`);
    assert.ok(SPEC.includes(size), `the spec does not state ${size}`);
  }
});

test("the figures move with CSS only, and stop for reduced motion", async () => {
  const home = await text("/");
  assert.equal((home.match(/<svg class="pv"/g) ?? []).length, 3);
  for (const svg of home.match(/<svg class="pv"[\s\S]*?<\/svg>/g)) {
    assert.match(svg, /role="img" aria-label="[^"]{20,}"/);
    assert.doesNotMatch(svg, /<animate|<script|href=/);
  }
  const calm = home.slice(home.indexOf("@media (prefers-reduced-motion:reduce)"));
  assert.match(calm.slice(0, 200), /\.pv \*\{animation:none\}/);
});
