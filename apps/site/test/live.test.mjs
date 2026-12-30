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

const ORIGIN = "https://frncaa.com";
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
  // Nothing that requests, stores, identifies or evaluates. The policy lets a
  // page reach this host only; this holds the script to requesting nothing.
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

test("the field is drawn off the page's thread, by this same script and no other", async () => {
  const body = await text("/live.js");
  // The one worker the script starts is itself: nothing new to serve, to cache or to allow.
  assert.deepEqual(body.match(/new Worker\([^)]*\)/g), ['new Worker("/live.js")']);
  assert.doesNotMatch(body, /importScripts|SharedWorker|serviceWorker|Blob\(/);
  // The policy has no worker-src, so a worker falls under script-src: this host only.
  const csp = (await get("/")).headers.get("content-security-policy");
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.doesNotMatch(csp, /worker-src|child-src/);
  // A browser that cannot hand its canvas to a worker draws it in the page as before.
  assert.match(body, /transferControlToOffscreen/);
  assert.match(body, /function here\(\)/);
});

test("the script is on the two pages with something for it to move, and on no other", async () => {
  for (const path of ["/", "/protocol"]) assert.match(await text(path), /<script src="\/live\.js" defer><\/script>/);
  for (const path of ["/security", "/faq", "/privacy", "/donate", "/report-abuse", "/android", "/nope"]) {
    assert.doesNotMatch(await text(path), /<script src=/, path);
  }
});

test("the page says everything without the script", async () => {
  const home = await text("/");
  // The hero's claim and download link are plain HTML over an empty canvas.
  assert.match(home, /<canvas id="field" aria-hidden="true"><\/canvas>/);
  assert.match(home, /<a class="cap go" href="\/download"/);
  // Every frame of the wire view is printed in full; the script only paces them.
  const protocol = await text("/protocol");
  const view = protocol.slice(protocol.indexOf('id="trace"'), protocol.indexOf("what it is built from"));
  const frames = [
    ...view.matchAll(
      /<li class="c-(pub|id|enc)" data-fly="(?:out|in) s[1-5] c-\1(?: k-(?:id|root|msg))?">\s*<div class="fl">.*?<b>([^<]+)<\/b>/g,
    ),
  ];
  assert.deepEqual(
    frames.map((m) => m[2]),
    ["init", "challenge", "proof", "receipt", "msg", "msg + step", "receipt"],
  );
  assert.equal((view.match(/<div class="fbar">/g) ?? []).length, 7);
  // The controls are there for the script to wake, one mark per frame; without it they stay out of sight.
  assert.deepEqual(
    [...view.matchAll(/<button type="button" data-go="(-?\d)" aria-label="[^"]+">/g)].map((m) => m[1]),
    ["-1", "0", "1"],
  );
  assert.equal((view.match(/<span class="dots">(?:<i><\/i>){7}<\/span>/g) ?? []).length, 1);
  assert.match(protocol, /\.ctl\{display:none;/);
  assert.match(protocol, /\.trace\.run \.ctl\{display:flex\}/);
  assert.doesNotMatch(view, / hidden\b/);
  // The three machines, and which of them holds keys.
  for (const who of ["your phone", "server", "their phone"]) assert.ok(view.includes(`<b>${who}</b>`), who);
  assert.match(view, /<b>server<\/b><small>no key<\/small>/);
  // It is labelled as a replay: nothing on this site watches anyone's messages.
  assert.match(view, /a replay, nobody's traffic/);
});

test("the wire view uses the protocol's own names and numbers", async () => {
  const home = await text("/protocol");
  // Derivation labels, quoted from the spec.
  for (const label of ["hqchat/v2/msg", "hqchat/v2/root"]) {
    assert.ok(home.includes(`"${label}"`), `the page does not show ${label}`);
    assert.ok(SPEC.includes(`"${label}"`), `the spec has no ${label}`);
  }
  // The two frame formats and their fixed sizes.
  assert.match(SPEC, /magic `HQCE`/);
  assert.match(SPEC, /magic `HQCH`/);
  assert.match(SPEC, /\| 102 \| challenge: `u32 len` \+ HQC ciphertext; proof: 32 bytes/);
  assert.match(home, /HQCH header 102 B/);
  assert.match(home, /proof 32 B/);
  assert.match(SPEC, /\| 95 \| msgId length/);
  assert.match(home, /header 96 B/);
  // The record an init carries: the identity key, the tree's root and the epoch.
  assert.match(SPEC, /record = identityPk \(7,237 B\) ‖ prekeyRoot \(32 B\) ‖ u64 epoch/);
  assert.equal(7237 + 32 + 8, 7277);
  assert.match(home, /your record 7,277 B/);
  // Padding, the cost of a step and of an init, and the tree's width.
  assert.match(SPEC, /256-byte classes/);
  assert.match(home, /text, padded to 256 B/);
  assert.match(SPEC, /about 21\.7 kB/);
  assert.match(home, /about 21\.7 kB more/);
  assert.match(SPEC, /an `init` with a one-time prekey is about\s+58 kB/);
  assert.match(home, /<b>init<\/b><span class="sz">58 kB<\/span>/);
  assert.match(SPEC, /512 medium-term prekeys/);
  assert.match(home, /512 weekly keys/);
  // HQC-256's sizes are the spec's.
  for (const size of ["7,237 B", "14,421 B"]) {
    assert.ok(home.includes(size), `the protocol page does not state ${size}`);
    assert.ok(SPEC.includes(size), `the spec does not state ${size}`);
  }
});

test("the replay leaves time to read a frame, and the reader can hold it", async () => {
  const script = await text("/live.js");
  const ms = (name) => Number(script.match(new RegExp(`${name} = (\\d+)`))[1]);
  assert.ok(ms("FRAME_MS") >= 6000, "a frame has several parts and a note: give it at least six seconds");
  assert.ok(ms("LAST_MS") > ms("FRAME_MS"), "the last frame waits longer before the replay starts over");
  // Pause, and a step either way, by the buttons the page already holds.
  assert.match(script, /closest\("\[data-go\]"\)/);
  assert.match(script, /classList\.toggle\("held", held\)/);
  // The packet's flight and the figures keep the same unhurried pace.
  const home = await text("/");
  const seconds = (rule) => Number(home.match(rule)[1]);
  assert.ok(seconds(/\.lane\.out \.pkt\{opacity:1; animation:fly-out ([\d.]+)s/) >= 2.5);
  assert.ok(seconds(/\.pv \.run\{[^}]*animation:run ([\d.]+)s/) >= 2);
  assert.ok(seconds(/\.pv \.lit4\{animation:lit4 ([\d.]+)s/) >= 10);
});
