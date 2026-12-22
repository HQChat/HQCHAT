/**
 * The figures: the drawings each page explains itself with.
 *
 * They are pictures of real things, so their numbers are checked against the
 * vendored HQC parameters and the protocol spec, and their shape against what
 * a drawing on these pages has to be: described, self-contained, moved by CSS
 * only, and never wider than its frame.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import worker from "../src/index.js";

const ORIGIN = "https://hqchat.app";
const text = async (path) => (await worker.fetch(new Request(`${ORIGIN}${path}`))).text();
const repo = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const SPEC = repo("docs/architecture/e2ee-protocol.md");
const HQC = repo("native/hqc/upstream/src/ref/hqc-5/parameters.h");

/** How many figures each page carries. A page that loses its pictures fails here. */
/** /security carries the protocol write-up as its last part, with its ten figures. */
const FIGURES = { "/": 4, "/security": 13, "/open-source": 3, "/compare": 3 };

const figuresOf = (body) => body.match(/<svg class="pv[\s\S]*?<\/svg>/g) ?? [];
const param = (name) => Number(HQC.match(new RegExp(`#define ${name}\\s+(\\d+)`))[1]);
const grouped = (n) => n.toLocaleString("en-US");

test("each page has its figures", async () => {
  for (const [path, count] of Object.entries(FIGURES)) {
    assert.equal(figuresOf(await text(path)).length, count, path);
  }
});

test("a figure is described, self-contained, and moved by CSS alone", async () => {
  for (const path of Object.keys(FIGURES)) {
    for (const svg of figuresOf(await text(path))) {
      assert.match(svg, /^<svg class="pv[^"]*" viewBox="0 0 \d+ \d+" role="img" aria-label="[^"]{20,}">/, path);
      assert.doesNotMatch(svg, /<animate|<script|<image|<use|href=|https?:/, path);
    }
  }
});

test("no label runs past the edge of its figure", async () => {
  // JetBrains Mono at 10.5px advances 6.3px a character.
  const ADVANCE = 6.3;
  for (const path of Object.keys(FIGURES)) {
    for (const svg of figuresOf(await text(path))) {
      const width = Number(svg.match(/viewBox="0 0 (\d+)/)[1]);
      for (const [, x, label] of svg.matchAll(/<text[^>]* x="([\d.]+)"[^>]*>([^<]*)<\/text>/g)) {
        const chars = label.replace(/&amp;/g, "&").length;
        assert.ok(Number(x) + chars * ADVANCE <= width, `${path}: "${label}" ends past ${width}`);
      }
    }
  }
});

test("the figures stop for a visitor who asked for less motion", async () => {
  const home = await text("/");
  const calm = home.slice(home.indexOf("@media (prefers-reduced-motion:reduce)"));
  assert.match(calm.slice(0, 260), /\.pv \*,\.pkt,\.led,\.kc\{animation:none\}/);
});

test("HQC-256 in the pictures is HQC-256 in the source", async () => {
  const crypto = await text("/security");
  const hqc = crypto.slice(crypto.indexOf('id="hqc"'), crypto.indexOf("where HQC comes from"));
  assert.equal(param("PARAM_SECURITY"), 256);
  // The row length, and the ones in each secret and in each of the sender's rows.
  assert.ok(hqc.includes(`${param("PARAM_OMEGA")} ones in ${grouped(param("PARAM_N"))} bits`));
  assert.equal(param("PARAM_OMEGA_R"), param("PARAM_OMEGA_E"));
  assert.ok(hqc.includes(`${param("PARAM_OMEGA_R")} ones each`));
  assert.ok(hqc.includes(`${param("PARAM_OMEGA_R")} in each of r1, r2 and e`));
  // The code: Reed-Solomon over Reed-Muller blocks.
  assert.equal(param("PARAM_N1") * param("PARAM_N2"), param("PARAM_N1N2"));
  assert.ok(hqc.includes(`a codeword of ${grouped(param("PARAM_N1N2"))} bits`));
  assert.ok(hqc.includes(`length ${param("PARAM_N1")} over Reed-Muller blocks of ${param("PARAM_N2")} bits`));
  assert.ok(hqc.includes(`2<sup>-${param("PARAM_DFR_EXP")}</sup>`));
  // The formulas are the ones hqc.c computes.
  const pke = repo("native/hqc/upstream/src/ref/hqc.c");
  assert.match(pke, /vect_mul\(s, y, h\);\s*vect_add\(s, x, s,/);
  assert.match(pke, /vect_mul\(u, r2, h\);\s*vect_add\(u, r1, u,/);
  assert.match(pke, /vect_mul\(tmp1, y, u\);/);
  for (const formula of ["s = x + h·y", "u = r1 + h·r2", "v = code + s·r2 + e"]) {
    assert.ok(hqc.includes(formula), formula);
  }
  // The sizes are the spec's.
  for (const size of ["7,237 B", "14,421 B"]) {
    assert.ok(hqc.includes(size) && SPEC.includes(size), size);
  }
});

test("the tree, the handshake and the ratchet are drawn as the spec has them", async () => {
  const crypto = await text("/security");
  // 512 leaves, depth 9, and a proof of nine sibling hashes of 32 bytes.
  assert.match(SPEC, /512 medium-term prekeys/);
  assert.match(SPEC, /depth 9/);
  assert.match(SPEC, /the 9 sibling hashes to the root/);
  assert.equal(2 ** 9, 512);
  assert.match(crypto, /512 leaves, depth 9; 16 drawn/);
  assert.match(crypto, /the proof: 9 hashes, 288 B/);
  assert.equal(9 * 32, 288);
  // Three encapsulations, and what each is for.
  assert.match(SPEC, /\(ctId, ssId\) = Encaps\(identityPk\)\s+authenticates the responder/);
  assert.match(SPEC, /\(ctMt, ssMt\) = Encaps\(mtPk_mtIndex\)\s+forward secrecy/);
  assert.match(crypto, /ctId, to the identity key, authenticates the other side/);
  // The turn rule.
  assert.match(SPEC, /carried 32 messages or\s+lived 15 minutes/);
  assert.match(crypto, /carried 32 messages or lived 15 minutes/);
});

test("the comparison's pictures say what its table says", async () => {
  const compare = await text("/compare");
  const row = (name) => compare.match(new RegExp(`<tr><th[^>]*>${name}</th>([\\s\\S]*?)</tr>`))?.[1] ?? "";
  const cells = (name) =>
    [...row(name).matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/\s+/g, " ").trim());
  const [signup] = figuresOf(compare);
  const order = ["hqChat", "Signal", "WhatsApp", "Telegram", "iMessage", "SimpleX"];
  const given = cells("To sign up you give");
  assert.equal(given.length, order.length, "the sign-up row was not found in the table");
  for (const [i, name] of order.entries()) {
    assert.ok(signup.includes(`>${name}</text>`), name);
    assert.ok(signup.includes(`>${given[i]}</text>`), `${name}: ${given[i]}`);
  }
});

test("the bill is drawn as it adds up, under the providers' marks", async () => {
  for (const path of ["/", "/donate"]) {
    const body = await text(path);
    const zones = [...body.matchAll(/<div class="zone" style="--n:(\d)">([\s\S]*?)<\/p>\s*<\/div>/g)];
    const named = zones.map((m) =>
      m[2].match(/<p class="zname">(<svg class="brand"[^>]*><path d="[^"]+"\/><\/svg>)?<b>([^<]+)<\/b>/),
    );
    assert.deepEqual(
      named.map((m) => m[2]),
      ["DigitalOcean", "Cloudflare", "Apple", "Domain", "Sentry"],
      path,
    );
    // A company's perimeter opens with its mark beside its name; the domain is nobody's brand.
    assert.deepEqual(
      named.map((m) => Boolean(m[1])),
      [true, true, true, false, true],
      path,
    );
    let total = 0;
    for (const [, count, zone] of zones) {
      // Every server or service has an icon and its own cost on top of it.
      const tags = [...zone.matchAll(/<li><span class="tag[^"]*">\$(\d+)<\/span><svg class="ico"/g)].map((m) =>
        Number(m[1]),
      );
      assert.equal(tags.length, Number(count), path);
      // A perimeter that holds several states their sum; one that holds a single service does not repeat it.
      const sum = tags.reduce((a, b) => a + b, 0);
      const stated = zone.match(/<span class="sub[^"]*">\$(\d+)<\/span>/);
      if (tags.length > 1) assert.equal(Number(stated[1]), sum, path);
      else assert.equal(stated, null, path);
      total += sum;
    }
    // The sentence under it and the meter say the same total, in the same proportions.
    assert.ok(body.includes(`about $${total} a month`), `${path}: the total is $${total}`);
    const meter = body.match(/<div class="meter" role="img" aria-label="([^"]+)">([\s\S]*?)<\/div>/);
    assert.equal(meter[1], `about $${total} a month: DigitalOcean $51, Apple $8, Domain $1`);
    const shares = [...meter[2].matchAll(/flex:(\d+)/g)].map((m) => Number(m[1]));
    assert.equal(
      shares.reduce((a, b) => a + b, 0),
      total,
      path,
    );
    // One colour: a mark takes the text's, and the only green is a cost that is not zero.
    assert.match(body, /\.brand\{[^}]*fill:currentColor\}/);
    assert.doesNotMatch(body, /class="zone z-|\.z-(sky|amber|white|rose|violet)/, path);
  }
});

test("a colour means the same thing in every figure", async () => {
  const security = await text("/security");
  // The legend names the five, once on the front page and once above the protocol.
  for (const body of [security, await text("/")]) {
    const legend = body.match(/<p class="hues">([\s\S]*?)<\/p>/)[1];
    assert.deepEqual(
      [...legend.matchAll(/<span class="c-([a-z]+)"><i><\/i>([^<]+)<\/span>/g)].map((m) => `${m[1]}: ${m[2]}`),
      [
        "id: identity",
        "pub: public key material",
        "root: root and chain keys",
        "msg: message keys, sealed content",
        "bad: noise, or an attacker",
      ],
    );
  }
  for (const [name, hue] of [
    ["id", "amber"],
    ["pub", "purple-light"],
    ["root", "sky"],
    ["bad", "rose"],
  ]) {
    assert.ok(security.includes(`.c-${name}{--c:var(--${hue})}`), name);
  }
  // Identity is amber wherever it is drawn: the tree's root, the identity key, the challenge.
  assert.match(security, /<text class="c-id"[^>]*>prekeyRoot<\/text>/);
  assert.match(security, /<text class="c-id"[^>]*>identity<\/text>/);
  assert.match(security, /<text class="c-id"[^>]*>challenge: one, to your key<\/text>/);
  // Root and chain keys are sky, message keys green, noise rose.
  assert.match(security, /<text class="c-root"[^>]*>chain key<\/text>/);
  assert.match(security, /<text class="c-msg"[^>]*>message keys: one each, used once<\/text>/);
  assert.match(security, /<text class="c-bad"[^>]*>noise<\/text>/);
  // The frames on the wire use the same four for their parts.
  const home = await text("/");
  for (const part of [
    '<i class="id">your record 7,277 B</i>',
    '<i class="pub">ctId 14,421 B</i>',
    '<i class="enc">text, padded to 256 B</i>',
  ]) {
    assert.ok(home.includes(part), part);
  }
});

test("every figure is drawn in cells, as the field on the front page is", async () => {
  for (const path of Object.keys(FIGURES)) {
    for (const svg of figuresOf(await text(path))) {
      // Square cells and nothing rounder: no discs, no softened corners.
      assert.doesNotMatch(svg, /<circle|<ellipse/, path);
      for (const [rect] of svg.matchAll(/<rect [^>]*>/g)) assert.doesNotMatch(rect, / rx=/, `${path}: ${rect}`);
      // A line that carries something has a lit cell running along it.
      const flows = [...svg.matchAll(/<path class="flow[^"]*" d="([^"]+)"\/>/g)].map((m) => m[1]);
      const runs = [...svg.matchAll(/<path class="run[^"]*" d="([^"]+)"\/>/g)].map((m) => m[1]);
      assert.deepEqual(runs, flows, path);
    }
  }
  const home = await text("/");
  // Every line is a row of cells.
  assert.match(home, /\.pv path\{[^}]*stroke-width:2; stroke-dasharray:2 5\}/);
  assert.doesNotMatch(home, /stroke-linecap:round|stroke-linejoin:round/);
  // Nothing glides: each moving part of a figure, and the packet, goes a cell at a time.
  const moving = [...home.matchAll(/\.(?:pv|pkt|trace\.run \.lane)[^{}]*\{[^}]*animation:([^;}]+)/g)].map((m) => m[1]);
  assert.ok(moving.length >= 10, "the figures move");
  for (const animation of moving) assert.match(animation, /steps\(\d+\)|^none$/, animation);
  // The frames around them are eased by a few pixels, no more.
  const [, small, medium, large] = home.match(/--r-s:(\d+)px; --r-m:(\d+)px; --r-l:(\d+)px/).map(Number);
  assert.ok(small <= medium && medium <= large && large <= 6, "corners stay close to square");
});
