import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVED, STUCK, buildProblem, nameChanges, versionState } from "./asc-review.mjs";

const build = (attributes) => ({ attributes: { version: "42", ...attributes } });

test("the current state attribute wins over the deprecated one", () => {
  assert.equal(versionState({ attributes: { appVersionState: APPROVED, appStoreState: "IN_REVIEW" } }), APPROVED);
  assert.equal(versionState({ attributes: { appStoreState: "IN_REVIEW" } }), "IN_REVIEW");
  assert.equal(versionState(null), null);
});

test("approval is not a stuck state", () => {
  assert.ok(!STUCK.has(APPROVED));
  assert.ok(STUCK.has("REJECTED"));
});

test("a processed build with a compliance answer can be submitted", () => {
  assert.equal(buildProblem(build({ processingState: "VALID", usesNonExemptEncryption: true })), null);
  assert.equal(buildProblem(build({ processingState: "VALID", usesNonExemptEncryption: false })), null);
});

test("export compliance is never guessed", () => {
  assert.match(buildProblem(build({ processingState: "VALID" })), /export compliance/);
  assert.match(buildProblem(build({ processingState: "VALID", usesNonExemptEncryption: null })), /export compliance/);
});

test("unprocessed, invalid and expired builds are refused", () => {
  assert.match(buildProblem(build({ processingState: "PROCESSING", usesNonExemptEncryption: true })), /PROCESSING/);
  assert.match(buildProblem(build({ processingState: "INVALID", usesNonExemptEncryption: true })), /INVALID/);
  assert.match(
    buildProblem(build({ processingState: "VALID", expired: true, usesNonExemptEncryption: true })),
    /expired/,
  );
});

// A listing record as the name step sees it: its state and its localizations.
const info = (state, names, attribute = "state") => ({
  attributes: { [attribute]: state },
  localizations: Object.entries(names).map(([id, name]) => ({ id, attributes: { name } })),
});

test("the listing's name changes on the record that is open, in every language", () => {
  const infos = [
    info("READY_FOR_DISTRIBUTION", { live: "hqChat" }),
    info("PREPARE_FOR_SUBMISSION", { en: "hqChat", fr: "hqChat" }),
  ];
  assert.deepEqual(nameChanges(infos, "Frncaa"), ["en", "fr"]);
});

test("a language that already carries the name is left alone", () => {
  assert.deepEqual(nameChanges([info("PREPARE_FOR_SUBMISSION", { en: "Frncaa", fr: "hqChat" })], "Frncaa"), ["fr"]);
  assert.deepEqual(nameChanges([info("REJECTED", { en: "Frncaa" }, "appStoreState")], "Frncaa"), []);
});

test("a listing already under the name needs no open record", () => {
  const infos = [info("REPLACED_WITH_NEW_INFO", { old: "hqChat" }), info("READY_FOR_DISTRIBUTION", { live: "Frncaa" })];
  assert.deepEqual(nameChanges(infos, "Frncaa"), []);
});

test("a version is not submitted under a name its listing cannot take", () => {
  assert.throws(() => nameChanges([info("READY_FOR_DISTRIBUTION", { live: "hqChat" })], "Frncaa"), /no listing record/);
  assert.throws(() => nameChanges([info("IN_REVIEW", { en: "hqChat" })], "Frncaa"), /no listing record/);
});

test("a name the App Store would refuse is refused before any request", () => {
  assert.throws(() => nameChanges([], "x"), /2 to 30/);
  assert.throws(() => nameChanges([], "a".repeat(31)), /2 to 30/);
  assert.throws(() => nameChanges([], ""), /2 to 30/);
});
