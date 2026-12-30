/**
 * How the pages look, where a rule can say it: a flat ground, green as the one
 * accent outside the protocol's figures, a phone header on one row, links a
 * thumb can hit and no running text under 13 px.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.js";

const home = await (await worker.fetch(new Request("https://frncaa.com/"))).text();
// Comments are dropped: one that sits before a rule would read as part of its selector.
const css = home.slice(home.indexOf("<style>") + 7, home.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of every rule whose selector list holds `selector`, outside any media query. */
function rules(selector) {
  const flat = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  return [...flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1].split(",").some((s) => s.trim() === selector))
    .map((m) => m[2]);
}
/** The rules inside the media query for screens up to `width` px wide. */
function upTo(width) {
  const at = css.indexOf(`@media (max-width:${width}px){`);
  assert.ok(at >= 0, `no rules for screens up to ${width}px`);
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(at, i);
  }
  return "";
}

test("the ground is flat: a faint grid and no glow", () => {
  for (const ground of [...rules("body::before"), ...rules("body.home::before")]) {
    assert.doesNotMatch(ground, /radial-gradient/, "a soft glow behind the page");
  }
});

test("outside the protocol's figures, the accent is green and never purple", () => {
  for (const selector of [".kicker .seg", "h1 i", ".cmd em", "pre u", ".trace-bar i", ".card.vio"]) {
    for (const rule of rules(selector)) assert.doesNotMatch(rule, /purple|123,47,247|160,107,255/, selector);
  }
  // Every feature tile wears the same colour.
  assert.doesNotMatch(css, /\.feats li:nth-child[^{]*\.tile\{/);
});

test("on a phone the header is one row: the logo and a menu that opens without a script", () => {
  // The same links twice: in the row on a wide screen, in a disclosure on a narrow one.
  const bar = home.slice(home.indexOf('<header class="bar">'), home.indexOf("</header>"));
  const [wide, narrow] = [...bar.matchAll(/<nav aria-label="(main|menu)">([\s\S]*?)<\/nav>/g)];
  assert.deepEqual([wide?.[1], narrow?.[1]], ["main", "menu"]);
  const hrefs = (nav) => [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs(narrow[2]), hrefs(wide[2]), "the menu holds the links of the row");
  assert.match(bar, /<details class="menu"><summary class="cap">menu<\/summary><nav aria-label="menu">/);
  assert.deepEqual(
    rules(".menu").map((rule) => rule.match(/display:(\w+)/)?.[1]),
    ["none"],
    "the menu is for narrow screens",
  );
  const phone = upTo(760);
  assert.match(phone, /\.bar > nav\{display:none\}/);
  assert.match(phone, /\.menu\{display:block\}/);
  assert.match(phone, /\.bar\{[^}]*flex-wrap:nowrap/);
});

test("on a phone the field stays behind the words", () => {
  assert.match(upTo(760), /#field\.on\{opacity:\.[1-4]\d?\}/);
});

test("a link inside a line of small text is tall enough for a thumb", () => {
  const phone = upTo(760);
  const rule = phone.match(/\.note a,\.more a,\.aside a,\.legal a,\.who a,footer p a\{([^}]*)\}/)?.[1];
  assert.ok(rule, "no rule for links in small text");
  const pad = Number(rule.match(/padding:(\d+)px 0/)?.[1]);
  assert.ok(pad >= 8, `a ${pad}px pad leaves the link under 32px tall`);
  // And the lines are far enough apart that two such links do not overlap.
  const lines = phone.match(/\.note\.legal,\.more,footer \.legal,footer p\{line-height:([\d.]+)\}/)?.[1];
  assert.ok(Number(lines) >= 2.2, "lines of links need room between them");
});

test("no running text is set under 13 px", () => {
  for (const selector of [".note", ".lbl", "pre", ".hues", ".hud dt", ".aside", ".updated", ".stamp", ".cmd"]) {
    const sizes = rules(selector).flatMap((rule) =>
      [...rule.matchAll(/font-size:([\d.]+)px/g)].map((m) => Number(m[1])),
    );
    assert.ok(sizes.length > 0, `${selector} sets no size`);
    for (const size of sizes) assert.ok(size >= 13, `${selector} is ${size}px`);
  }
});
