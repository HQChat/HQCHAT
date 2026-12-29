#!/usr/bin/env node
// The app icon: a ring of twelve square cells around one green core, each with
// a flat shadow. This file is the drawing; the images and drawings in the apps
// are written from it.
//
//   node scripts/app-icon.mjs      writes the Android drawings and the iOS images
//                                  (the images need rsvg-convert on the PATH)
//
// The drawing sits on a grid of 60 units, one per point of an iPhone
// home-screen icon. The cells are centred on whole grid points of a circle of
// radius 17: 8, 15, 17 is a Pythagorean triple, so (8, 15) and (15, 8) are on
// that circle exactly, and close enough to 30° and 60° to read as an even ring.
// With a cell of 5 the clear space is 3 between cells side by side and 2.8
// corner to corner, so the ring looks evenly spaced all the way round.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Sizes in grid units. `shadow` is how far each shadow sits down and to the right of its face. */
export const GEOMETRY = Object.freeze({ grid: 60, radius: 17, cell: 5, core: 12, shadow: 1.5 });

/** Cell centres from the tile's centre, clockwise from the top. */
export const RING = Object.freeze([
  [0, -17],
  [8, -15],
  [15, -8],
  [17, 0],
  [15, 8],
  [8, 15],
  [0, 17],
  [-8, 15],
  [-15, 8],
  [-17, 0],
  [-15, -8],
  [-8, -15],
]);

/** The apps' own colours: screen black, primary text, bright green, deep green. */
export const COLORS = Object.freeze({ tile: "#070809", cell: "#eef0f3", core: "#1bd676", shadow: "#0f7d49" });

/** Android's adaptive icon: a 108 dp canvas of which 72 dp shows, and a circle of radius 33 dp no launcher crops. */
export const ANDROID = Object.freeze({ canvas: 108, visible: 72, safeRadius: 33, unit: 72 / GEOMETRY.grid });

/** The image files of the iOS icon set, and the side of each in pixels. */
export const IOS_IMAGES = Object.freeze({
  "HQChat-1024.png": 1024,
  "mac-16.png": 16,
  "mac-32.png": 32,
  "mac-64.png": 64,
  "mac-128.png": 128,
  "mac-256.png": 256,
  "mac-512.png": 512,
});

/** Every square of the mark as `{ x, y, side, core }`, top-left corner first, in units of `unit` around `centre`. */
function squares(centre, unit) {
  const { cell, core } = GEOMETRY;
  const at = (cx, cy, side, isCore) => ({
    x: centre + (cx - side / 2) * unit,
    y: centre + (cy - side / 2) * unit,
    side: side * unit,
    core: isCore,
  });
  return [...RING.map(([x, y]) => at(x, y, cell, false)), at(0, 0, core, true)];
}

const number = (value) => String(Number(value.toFixed(2)));

/** The icon as an SVG on the 60-unit grid. */
export function svg() {
  const { grid, shadow } = GEOMETRY;
  const rect = (x, y, side, fill) => `<rect x="${number(x)}" y="${number(y)}" width="${number(side)}" height="${number(side)}" fill="${fill}"/>`;
  const all = squares(grid / 2, 1);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${grid} ${grid}">`,
    rect(0, 0, grid, COLORS.tile),
    ...all.map((s) => rect(s.x + shadow, s.y + shadow, s.side, COLORS.shadow)),
    ...all.map((s) => rect(s.x, s.y, s.side, s.core ? COLORS.core : COLORS.cell)),
    "</svg>",
    "",
  ].join("\n");
}

const argb = (hex) => `#FF${hex.slice(1).toUpperCase()}`;

function androidVector(comment, paths) {
  const { canvas } = ANDROID;
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<!-- ${comment} Written by scripts/app-icon.mjs. -->`,
    '<vector xmlns:android="http://schemas.android.com/apk/res/android"',
    `    android:width="${canvas}dp" android:height="${canvas}dp" android:viewportWidth="${canvas}" android:viewportHeight="${canvas}">`,
    ...paths.map(([fill, data]) => `    <path android:fillColor="${fill}" android:pathData="${data}" />`),
    "</vector>",
    "",
  ].join("\n");
}

const androidSquare = (x, y, side) => `M${number(x)},${number(y)}h${number(side)}v${number(side)}h-${number(side)}z`;

/** The mark in colour, inside the circle every launcher keeps. */
export function androidForeground() {
  const { canvas, unit } = ANDROID;
  const offset = GEOMETRY.shadow * unit;
  const all = squares(canvas / 2, unit);
  return androidVector("The ring of cells around a green core, each with its flat shadow.", [
    ...all.map((s) => [argb(COLORS.shadow), androidSquare(s.x + offset, s.y + offset, s.side)]),
    ...all.map((s) => [argb(s.core ? COLORS.core : COLORS.cell), androidSquare(s.x, s.y, s.side)]),
  ]);
}

/** The mark alone in one colour, which Android tints for themed icons. */
export function androidMonochrome() {
  const { canvas, unit } = ANDROID;
  return androidVector(
    "The ring and its core alone, for themed icons.",
    squares(canvas / 2, unit).map((s) => ["#FFFFFFFF", androidSquare(s.x, s.y, s.side)]),
  );
}

/** The flat tile behind the mark. */
export function androidBackground() {
  const { canvas } = ANDROID;
  return androidVector("The icon's tile: the apps' screen black, flat.", [[argb(COLORS.tile), `M0,0h${canvas}v${canvas}h-${canvas}z`]]);
}

function write() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const drawable = join(root, "apps/kotlin/android/src/main/res/drawable");
  writeFileSync(join(drawable, "ic_launcher_foreground.xml"), androidForeground());
  writeFileSync(join(drawable, "ic_launcher_monochrome.xml"), androidMonochrome());
  writeFileSync(join(drawable, "ic_launcher_background.xml"), androidBackground());

  const set = join(root, "apps/apple/HQChat/Assets.xcassets/AppIcon.appiconset");
  for (const [name, size] of Object.entries(IOS_IMAGES)) {
    const made = spawnSync("rsvg-convert", ["-w", String(size), "-h", String(size), "-o", join(set, name)], { input: svg() });
    if (made.error || made.status !== 0) {
      console.error(`rsvg-convert could not write ${name}: ${made.error?.message ?? made.stderr}`);
      process.exit(1);
    }
  }
  console.log(`wrote 3 Android drawings and ${Object.keys(IOS_IMAGES).length} iOS images`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) write();
