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
const FIGURES = { "/": 4, "/security": 3, "/open-source": 3, "/compare": 3, "/crypto": 10 };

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
  assert.match(calm.slice(0, 220), /\.pv \*,\.pkt\{animation:none\}/);
});

test("HQC-256 in the pictures is HQC-256 in the source", async () => {
  const crypto = await text("/crypto");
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
  const crypto = await text("/crypto");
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

test("the cost bars are in proportion", async () => {
  const donate = await text("/donate");
  const rows = [...donate.matchAll(/<i class="share" style="width:(\d+)%"><\/i><\/td><td>\$(\d+)<\/td>/g)];
  assert.ok(rows.length >= 5);
  const top = Math.max(...rows.map((m) => Number(m[2])));
  for (const [, width, dollars] of rows) assert.equal(Number(width), Math.round((Number(dollars) / top) * 100));
});
