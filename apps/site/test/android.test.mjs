/**
 * /android: the preview APK for friends, ahead of Google Play's testing. An
 * unlisted page (noindex, out of the sitemap and the nav) that links to the
 * APK the Android preview workflow publishes as a GitHub release.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ORIGIN = "https://hqchat.app";
const get = (path) => worker.fetch(new Request(`${ORIGIN}${path}`));
// Written out here, not imported: a typo in the Worker's copy must fail a test.
const APK_URL = "https://github.com/LigneLibre/Frncaa/releases/download/android-preview/hqchat-android-preview.apk";
const RELEASE_URL = "https://github.com/LigneLibre/Frncaa/releases/tag/android-preview";

const page = async () => {
  const res = await get("/android");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  return res.text();
};

test("/android links to the preview APK and to its release page", async () => {
  const body = await page();
  assert.ok(body.includes(`href="${APK_URL}"`), "no link to the APK");
  assert.ok(body.includes(`href="${RELEASE_URL}"`), "no link to the release, where its SHA-256 and commit are");
  assert.equal((body.match(/<h1[\s>]/g) ?? []).length, 1, "one h1");
});

test("/android is unlisted: noindex, no canonical, not in the sitemap or on the home page", async () => {
  const body = await page();
  assert.match(body, /<meta name="robots" content="noindex/);
  assert.doesNotMatch(body, /rel="canonical"/);
  const sitemap = await (await get("/sitemap.xml")).text();
  assert.doesNotMatch(sitemap, /android/);
  const home = await (await get("/")).text();
  assert.doesNotMatch(home, /href="\/android"/);
});

test("/android says what a friend needs before installing", async () => {
  const body = await page();
  assert.match(body, /Android 12/, "the oldest Android it runs on (min SDK 31)");
  assert.match(body, /unknown apps/i, "how to let the browser install it");
  assert.match(body, /Google Play/, "that the Play version comes later");
  assert.match(body, /uninstall/i, "that moving to Play means uninstalling this one");
  assert.match(body, /profile/i, "and that uninstalling removes the profile on the phone");
});

test("/android runs no script and fetches nothing", async () => {
  const body = await page();
  assert.doesNotMatch(body, /<script\b/i);
  assert.doesNotMatch(body, /src="https?:/i);
});

test("the page and the workflow name the same release and file", () => {
  const workflow = readFileSync(join(REPO, ".github", "workflows", "android-preview.yml"), "utf8");
  assert.match(workflow, /^ {6}TAG: android-preview$/m, "the workflow publishes another tag");
  assert.match(workflow, /^ {6}APK: hqchat-android-preview\.apk$/m, "the workflow publishes another file name");
});
