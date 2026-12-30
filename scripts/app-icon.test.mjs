// The app icon's drawing: its proportions, and that every copy of it in the
// repository (the iOS images, the Android drawings, the logo both apps draw
// themselves, the site's icons and the logo in its header) carries the same
// numbers.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import {
  ANDROID,
  COLORS,
  GEOMETRY,
  IOS_IMAGES,
  RING,
  SITE,
  androidBackground,
  androidForeground,
  androidMonochrome,
  mark,
  siteFavicon,
  siteLogo,
  svg,
} from "./app-icon.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const { grid, radius, cell, core, shadow } = GEOMETRY;

test("twelve cells sit exactly on the circle, at whole grid points", () => {
  assert.equal(RING.length, 12);
  for (const [x, y] of RING) {
    assert.ok(Number.isInteger(x) && Number.isInteger(y), `(${x}, ${y}) is off the grid`);
    assert.equal(x * x + y * y, radius * radius, `(${x}, ${y}) is off the circle`);
  }
  assert.equal(new Set(RING.map(([x, y]) => `${x},${y}`)).size, 12);
});

test("the ring is the same seen from every side", () => {
  const has = (x, y) => RING.some(([a, b]) => a === x && b === y);
  for (const [x, y] of RING) {
    assert.ok(has(-x, y) && has(x, -y) && has(y, x), `(${x}, ${y}) has no mirror`);
  }
});

/** The clear space between two cells, measured the way the eye does: straight across, or corner to corner. */
function gap([ax, ay], [bx, by]) {
  const dx = Math.abs(ax - bx) - cell;
  const dy = Math.abs(ay - by) - cell;
  if (dx > 0 && dy > 0) return Math.hypot(dx, dy);
  return Math.max(dx, dy);
}

test("neighbouring cells are evenly spaced all the way round", () => {
  const gaps = RING.map((point, i) => gap(point, RING[(i + 1) % RING.length]));
  const narrowest = Math.min(...gaps);
  const widest = Math.max(...gaps);
  assert.ok(narrowest >= cell / 2, `a gap of ${narrowest} closes up when the icon is small`);
  assert.ok(widest - narrowest <= 0.25, `gaps run from ${narrowest} to ${widest}`);
});

test("a shadow never reaches the next cell", () => {
  for (let i = 0; i < RING.length; i++) {
    const [ax, ay] = RING[i];
    for (const [bx, by] of [RING[(i + 1) % RING.length], RING[(i + RING.length - 1) % RING.length]]) {
      const clearX = Math.abs(ax + shadow - bx) - cell;
      const clearY = Math.abs(ay + shadow - by) - cell;
      assert.ok(Math.max(clearX, clearY) >= 0.5, `the shadow of (${ax}, ${ay}) touches (${bx}, ${by})`);
    }
  }
});

test("the core is the largest thing, with room around it", () => {
  assert.ok(core >= 2 * cell);
  assert.ok(radius - cell / 2 - core / 2 - shadow >= cell, "the core crowds the ring");
});

test("the mark fills about two thirds of the tile", () => {
  const span = (2 * radius + cell) / grid;
  assert.ok(span >= 0.6 && span <= 0.7, `the ring spans ${span} of the tile`);
});

test("the drawing holds thirteen faces and thirteen shadows on a flat tile", () => {
  const drawing = svg();
  const rects = [...drawing.matchAll(/<rect [^>]*fill="(#[0-9a-f]{6})"/g)].map((m) => m[1]);
  assert.deepEqual(
    Object.fromEntries([...new Set(rects)].map((color) => [color, rects.filter((c) => c === color).length])),
    { [COLORS.tile]: 1, [COLORS.shadow]: 13, [COLORS.cell]: 12, [COLORS.core]: 1 },
  );
  assert.doesNotMatch(drawing, /gradient|filter|opacity/i);
});

test("on Android the mark stays inside the circle every launcher keeps", () => {
  const reach = Math.hypot(radius + cell / 2 + shadow, cell / 2 + shadow) * ANDROID.unit;
  assert.ok(reach <= ANDROID.safeRadius, `the mark reaches ${reach} dp, the safe circle ends at ${ANDROID.safeRadius}`);
  assert.equal(ANDROID.unit * grid, ANDROID.visible);
});

test("the Android drawings in the app are the ones this script writes", () => {
  const res = "apps/kotlin/android/src/main/res/drawable";
  assert.equal(read(`${res}/ic_launcher_foreground.xml`), androidForeground());
  assert.equal(read(`${res}/ic_launcher_monochrome.xml`), androidMonochrome());
  assert.equal(read(`${res}/ic_launcher_background.xml`), androidBackground());
});

test("the themed Android icon is the mark alone, in one colour", () => {
  const fills = [...androidMonochrome().matchAll(/android:fillColor="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(fills.length, 13);
  assert.deepEqual([...new Set(fills)], ["#FFFFFFFF"]);
});

test("every iOS image is in the app at its own size", () => {
  const set = "apps/apple/HQChat/Assets.xcassets/AppIcon.appiconset";
  const listed = new Set(JSON.parse(read(`${set}/Contents.json`)).images.map((image) => image.filename));
  assert.deepEqual([...listed].sort(), Object.keys(IOS_IMAGES).sort());
  for (const [name, size] of Object.entries(IOS_IMAGES)) {
    const png = readFileSync(join(root, set, name));
    assert.equal(png.toString("latin1", 1, 4), "PNG", name);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], name);
  }
});

/** The part of a source file from `from` up to `to`. */
function between(source, from, to) {
  const start = source.indexOf(from);
  assert.notEqual(start, -1, `no ${from}`);
  const end = source.indexOf(to, start);
  assert.notEqual(end, -1, `no end to ${from}`);
  return source.slice(start, end);
}

const pairs = (text, pattern) => [...text.matchAll(pattern)].map((m) => [Number(m[1]), Number(m[2])]);

test("the logo the iOS app draws uses the same numbers", () => {
  const swift = read("apps/apple/HQChat/Helpers/Design/Identity.swift");
  assert.deepEqual(pairs(between(swift, "static let ring", "\n    ]"), /\((-?\d+), (-?\d+)\)/g), RING);
  for (const [name, value] of Object.entries({ grid, cell, core, shadow })) {
    assert.match(swift, new RegExp(`static let ${name}: CGFloat = ${value}\\b`), name);
  }
});

test("the logo the Android app draws uses the same numbers", () => {
  const kotlin = read("apps/kotlin/ui/src/hqchat/app/ui/Design.kt");
  assert.deepEqual(pairs(between(kotlin, "val LOGO_RING", "\n)"), /(-?\d+) to (-?\d+)/g), RING);
  for (const [name, value] of Object.entries({ GRID: grid, CELL: cell, CORE: core, SHADOW: shadow })) {
    assert.match(kotlin, new RegExp(`const val LOGO_${name} = ${value}f\\b`), name);
  }
});

/** A PNG's pixels: `{ width, height, at(x, y) }`, where `at` gives `[r, g, b, a]`. Eight bits a channel, not interlaced. */
function decodePng(png) {
  assert.equal(png.toString("latin1", 1, 4), "PNG");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(png[24], 8, "bit depth");
  const channels = { 2: 3, 6: 4 }[png[25]];
  assert.ok(channels, `colour type ${png[25]}`);
  assert.equal(png[28], 0, "interlaced");
  const data = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? pixels[y * stride + i - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + i] : 0;
      const corner = i >= channels && y > 0 ? pixels[(y - 1) * stride + i - channels] : 0;
      const paeth = () => {
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        return a <= b && a <= c ? left : b <= c ? up : corner;
      };
      const predicted = [0, left, up, (left + up) >> 1, paeth()][filter];
      pixels[y * stride + i] = (raw[y * (stride + 1) + 1 + i] + predicted) & 255;
    }
  }
  const at = (x, y) => {
    const i = (y * width + x) * channels;
    return [pixels[i], pixels[i + 1], pixels[i + 2], channels === 4 ? pixels[i + 3] : 255];
  };
  return { width, height, at };
}

const rgb = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

/**
 * That an image of the mark has the core's green at its centre and a cell at the top of the ring. `box` is the side
 * of what the image shows, in grid units: the whole tile, or the mark alone.
 */
function assertIsTheMark(image, name, { box = grid, face = COLORS.cell } = {}) {
  const middle = Math.floor(image.width / 2);
  assert.deepEqual(image.at(middle, middle).slice(0, 3), rgb(COLORS.core), `${name}: the centre is not the core`);
  if (image.width >= 32) {
    const top = Math.floor((image.width * (box / 2 - radius)) / box);
    assert.deepEqual(image.at(middle, top).slice(0, 3), rgb(face), `${name}: no cell at the top of the ring`);
  }
}

/** How strongly two colours differ, as WCAG counts it: 1 is none, 21 is black on white. */
function contrast(one, other) {
  const light = (hex) => {
    const [r, g, b] = rgb(hex).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [high, low] = [light(one), light(other)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const site = read("apps/site/src/index.js");
const siteImage = (name) => Buffer.from(site.match(new RegExp(`const ${name} =\\n  "([^"]*)";`))[1], "base64");

test("the iOS images show the mark", () => {
  const set = "apps/apple/HQChat/Assets.xcassets/AppIcon.appiconset";
  for (const name of Object.keys(IOS_IMAGES)) assertIsTheMark(decodePng(readFileSync(join(root, set, name))), name);
});

const squaresOf = (drawing) => [...drawing.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="[\d.]+"/g)].map((m) => m.slice(1).map(Number));

test("the mark alone fills its square, with no tile behind it", () => {
  const reach = radius + cell / 2 + shadow;
  assert.equal(SITE.mark, 2 * reach, "the square is the ring and its shadows, centred on the core");
  const from = grid / 2 - reach;
  const drawing = mark();
  assert.match(drawing, new RegExp(`^<svg xmlns="http://www.w3.org/2000/svg" viewBox="${from} ${from} ${SITE.mark} ${SITE.mark}">`));
  assert.doesNotMatch(drawing, new RegExp(`${COLORS.tile}|width="${grid}"|gradient|filter|opacity|\n`, "i"));
  const all = squaresOf(drawing);
  assert.equal(all.length, 2 * (RING.length + 1), "thirteen faces and thirteen shadows");
  for (const [x, y, side] of all) assert.ok(x >= from && y >= from && x + side <= from + SITE.mark && y + side <= from + SITE.mark, "a square leaves the box");
});

test("the site's icon is the mark with nothing behind it, dark on a light tab and light on a dark one", () => {
  const icon = siteFavicon();
  assert.equal(site.match(/const FAVICON_SVG = `([^`]*)`;/)[1], icon);
  assert.equal(squaresOf(icon).length, 2 * (RING.length + 1));
  assert.doesNotMatch(icon, new RegExp(`width="${grid}"|gradient|filter|opacity|\n`, "i"));
  // The cells carry the dark face themselves, so a viewer that reads no style still draws the light-tab icon.
  assert.equal(icon.split(`class="c" fill="${COLORS.tile}"`).length - 1, RING.length);
  assert.match(icon, new RegExp(`<style>@media \\(prefers-color-scheme:dark\\)\\{\\.c\\{fill:${COLORS.cell}\\}\\}</style>`));
});

test("the logo in the site's header, and on the server's pages, is the mark alone with light cells", () => {
  const logo = siteLogo();
  assert.match(logo, new RegExp(`^<svg class="mark" viewBox="[\\d. ]+" width="${SITE.logo}" height="${SITE.logo}" aria-hidden="true" focusable="false">`));
  assert.doesNotMatch(logo, /xmlns|<style|'|`|\n/, "it sits inside a page, in a quoted string");
  assert.equal(logo.split(`fill="${COLORS.cell}"`).length - 1, RING.length);
  assert.doesNotMatch(logo, new RegExp(COLORS.tile, "i"));
  assert.equal(site.match(/const LOGO_MARK =\n  '([^']*)';/)?.[1], logo, "the site's header");
  assert.equal(read("services/server/src/server/donate.ts").match(/const LOGO_MARK =\n  '([^']*)';/)?.[1], logo, "the server's pages");
});

test("the site's touch icon keeps its tile: a phone's home screen shows nothing through it", () => {
  const image = decodePng(siteImage("TOUCH_ICON_PNG"));
  assert.deepEqual([image.width, image.height], [SITE.touchIcon, SITE.touchIcon]);
  assertIsTheMark(image, "the touch icon");
  assert.deepEqual(image.at(0, 0), [...rgb(COLORS.tile), 255], "the touch icon has no corners of its own: the phone cuts them");
});

test("the grey of favicon.ico's cells reads on a light tab and on a dark one", () => {
  for (const ground of ["#ffffff", "#202124"]) assert.ok(contrast(COLORS.either, ground) >= 3.5, `${COLORS.either} on ${ground}`);
});

test("the site's favicon.ico holds the mark at each of its sizes, with nothing behind it", () => {
  const ico = siteImage("FAVICON_ICO");
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, SITE.icoSizes.length]);
  SITE.icoSizes.forEach((size, i) => {
    const entry = 6 + 16 * i;
    assert.deepEqual([ico[entry], ico[entry + 1]], [size, size]);
    const start = ico.readUInt32LE(entry + 12);
    const image = decodePng(ico.subarray(start, start + ico.readUInt32LE(entry + 8)));
    assert.deepEqual([image.width, image.height], [size, size]);
    assertIsTheMark(image, `favicon.ico at ${size}`, { box: SITE.mark, face: COLORS.either });
    assert.equal(image.at(0, 0)[3], 0, `favicon.ico at ${size}: something is drawn in the corner`);
    // Between the core and the ring only a tile would show.
    const between = Math.floor(size / 2 + (size * ((core / 2 + shadow + radius - cell / 2) / 2)) / SITE.mark);
    assert.equal(image.at(between, Math.floor(size / 2))[3], 0, `favicon.ico at ${size}: a tile shows between the core and the ring`);
  });
});
