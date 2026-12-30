#!/usr/bin/env node
// The app icon: a ring of twelve square cells around one green core, each with
// a flat shadow. This file is the drawing; the images and drawings in the apps
// are written from it.
//
//   node scripts/app-icon.mjs      writes the Android drawings, the iOS images, the
//                                  site's icons and the logo of its header (needs
//                                  rsvg-convert on the PATH)
//
// The drawing sits on a grid of 60 units, one per point of an iPhone
// home-screen icon. The cells are centred on whole grid points of a circle of
// radius 17: 8, 15, 17 is a Pythagorean triple, so (8, 15) and (15, 8) are on
// that circle exactly, and close enough to 30° and 60° to read as an even ring.
// With a cell of 5 the clear space is 3 between cells side by side and 2.8
// corner to corner, so the ring looks evenly spaced all the way round.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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

/**
 * The apps' own colours: screen black, primary text, bright green, deep green. `either` is for a cell with nothing
 * behind it on a ground nobody can know: a grey four times off white and four times off a dark browser tab.
 */
export const COLORS = Object.freeze({ tile: "#070809", cell: "#eef0f3", core: "#1bd676", shadow: "#0f7d49", either: "#7c7e88" });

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

/**
 * The site's icons, held as text in its files. In a browser tab and in the header the mark stands alone, with
 * nothing behind it: `mark` is the side of the square that holds the ring and its shadows, centred on the core, and
 * `logo` the side of the header's logo in pixels. The touch icon keeps the tile, which a phone's home screen needs.
 */
export const SITE = Object.freeze({
  mark: 2 * (GEOMETRY.radius + GEOMETRY.cell / 2 + GEOMETRY.shadow),
  logo: 34,
  touchIcon: 180,
  icoSizes: Object.freeze([16, 32, 48]),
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

const rect = (x, y, side, fill, more = "") =>
  `<rect x="${number(x)}" y="${number(y)}" width="${number(side)}" height="${number(side)}"${more} fill="${fill}"/>`;

/** The shadows, then the faces over them. `face` colours the cells; `more` is added to each cell's tag. */
function faces(face, more = "") {
  const { grid, shadow } = GEOMETRY;
  const all = squares(grid / 2, 1);
  return [
    ...all.map((s) => rect(s.x + shadow, s.y + shadow, s.side, COLORS.shadow)),
    ...all.map((s) => (s.core ? rect(s.x, s.y, s.side, COLORS.core) : rect(s.x, s.y, s.side, face, more))),
  ];
}

/** The icon as an SVG on the 60-unit grid: the mark on its tile. */
export function svg() {
  const { grid } = GEOMETRY;
  return [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${grid} ${grid}">`, rect(0, 0, grid, COLORS.tile), ...faces(COLORS.cell), "</svg>", ""].join("\n");
}

const NAMESPACE = 'xmlns="http://www.w3.org/2000/svg"';

/** The part of the grid the mark alone fills, as an SVG `viewBox`. */
function markBox() {
  const from = (GEOMETRY.grid - SITE.mark) / 2;
  return `viewBox="${from} ${from} ${SITE.mark} ${SITE.mark}"`;
}

/** The mark with no tile behind it, on one line. `face` colours the cells. */
export const mark = ({ face = COLORS.cell } = {}) => `<svg ${NAMESPACE} ${markBox()}>${faces(face).join("")}</svg>`;

/**
 * The site's /favicon.svg: the mark alone. Its cells are dark, for a light tab, and turn light where the browser
 * says the tab is dark. The dark face is on each cell itself, so a viewer that reads no style draws the first.
 */
export const siteFavicon = () =>
  `<svg ${NAMESPACE} ${markBox()}><style>@media (prefers-color-scheme:dark){.c{fill:${COLORS.cell}}}</style>` +
  `${faces(COLORS.tile, ' class="c"').join("")}</svg>`;

/** The logo in the site's header: the mark alone with light cells, as markup for a dark page. */
export const siteLogo = () =>
  `<svg class="mark" ${markBox()} width="${SITE.logo}" height="${SITE.logo}" aria-hidden="true" focusable="false">${faces(COLORS.cell).join("")}</svg>`;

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

/** `drawing` as a PNG of `size` pixels a side. */
function png(drawing, size) {
  const made = spawnSync("rsvg-convert", ["-w", String(size), "-h", String(size)], { input: drawing, maxBuffer: 1 << 26 });
  if (made.error || made.status !== 0) {
    console.error(`rsvg-convert could not draw the icon at ${size}: ${made.error?.message ?? made.stderr}`);
    process.exit(1);
  }
  return made.stdout;
}

/** An .ico file holding `images`, PNGs listed as `[size, bytes]`. */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let start = header.length;
  images.forEach(([size, bytes], i) => {
    const entry = 6 + 16 * i;
    header[entry] = size;
    header[entry + 1] = size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(bytes.length, entry + 8);
    header.writeUInt32LE(start, entry + 12);
    start += bytes.length;
  });
  return Buffer.concat([header, ...images.map(([, bytes]) => bytes)]);
}

function write() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const drawable = join(root, "apps/kotlin/android/src/main/res/drawable");
  writeFileSync(join(drawable, "ic_launcher_foreground.xml"), androidForeground());
  writeFileSync(join(drawable, "ic_launcher_monochrome.xml"), androidMonochrome());
  writeFileSync(join(drawable, "ic_launcher_background.xml"), androidBackground());

  const set = join(root, "apps/apple/HQChat/Assets.xcassets/AppIcon.appiconset");
  for (const [name, size] of Object.entries(IOS_IMAGES)) writeFileSync(join(set, name), png(svg(), size));

  // favicon.ico cannot ask how dark its tab is, so its cells are the grey that reads on either.
  const anyGround = mark({ face: COLORS.either });
  const logo = [/(const LOGO_MARK =\n  ')[^']*(';)/, siteLogo()];
  const held = {
    "apps/site/src/index.js": {
      LOGO_MARK: logo,
      FAVICON_SVG: [/(const FAVICON_SVG = `)[^`]*(`;)/, siteFavicon()],
      FAVICON_ICO: [/(const FAVICON_ICO =\n  ")[^"]*(";)/, ico(SITE.icoSizes.map((size) => [size, png(anyGround, size)])).toString("base64")],
      TOUCH_ICON_PNG: [/(const TOUCH_ICON_PNG =\n  ")[^"]*(";)/, png(svg(), SITE.touchIcon).toString("base64")],
    },
    "services/server/src/server/donate.ts": { LOGO_MARK: logo },
  };
  for (const [file, names] of Object.entries(held)) {
    let source = readFileSync(join(root, file), "utf8");
    for (const [name, [place, value]] of Object.entries(names)) {
      if (!place.test(source)) {
        console.error(`${file} has no ${name} to replace`);
        process.exit(1);
      }
      source = source.replace(place, (_, before, after) => before + value + after);
    }
    writeFileSync(join(root, file), source);
  }

  console.log(`wrote 3 Android drawings, ${Object.keys(IOS_IMAGES).length} iOS images, the site's 3 icons and the logo of its header`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) write();
