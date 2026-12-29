// The app icon's drawing: its proportions, and that every copy of it in the
// repository (the iOS images, the Android drawings, the logo both apps draw
// themselves) carries the same numbers.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ANDROID, COLORS, GEOMETRY, IOS_IMAGES, RING, androidBackground, androidForeground, androidMonochrome, svg } from "./app-icon.mjs";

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
