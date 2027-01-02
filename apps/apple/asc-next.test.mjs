import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, nextBuild, nextVersion, openVersions, parseVersion } from "./asc-next.mjs";

test("versions are one to three integers", () => {
  assert.deepEqual(parseVersion("3"), [3, 0, 0]);
  assert.deepEqual(parseVersion("3.1"), [3, 1, 0]);
  assert.deepEqual(parseVersion("3.1.4"), [3, 1, 4]);
  for (const bad of ["", "v3", "3.1.4.1", "3.x", "3.1-beta", undefined]) assert.equal(parseVersion(bad), null);
});

test("versions compare numerically, not as text", () => {
  assert.ok(compareVersions("3.10.0", "3.9.0") > 0);
  assert.equal(compareVersions("3.1", "3.1.0"), 0);
});

test("without a request, the patch of the highest version goes up", () => {
  assert.equal(nextVersion({ existing: ["2.9.9", "3.0.0", "3.0.2"], project: "3.0.0" }), "3.0.3");
  assert.equal(nextVersion({ existing: ["3.0.9", "3.0.10"], project: "3.0.0" }), "3.0.11");
});

test("a project version above App Store Connect is used as is", () => {
  assert.equal(nextVersion({ existing: ["3.0.2"], project: "3.1.0" }), "3.1.0");
});

test("the first upload takes the project version", () => {
  assert.equal(nextVersion({ existing: [], project: "3.0.0" }), "3.0.0");
});

test("a requested version must be above everything uploaded", () => {
  assert.equal(nextVersion({ existing: ["3.0.2"], project: "3.0.0", requested: "3.1" }), "3.1.0");
  assert.throws(() => nextVersion({ existing: ["3.0.2"], project: "3.0.0", requested: "3.0.2" }), /must be higher/);
  assert.throws(() => nextVersion({ existing: ["3.0.2"], project: "3.0.0", requested: "3.0.1" }), /must be higher/);
  assert.throws(() => nextVersion({ existing: [], project: "3.0.0", requested: "next" }), /not a version/);
});

test("a requested version may be the one App Store Connect is waiting on", () => {
  const existing = ["3.10.7", "4.0.0"];
  assert.equal(nextVersion({ existing, open: ["4.0.0"], project: "3.0.0", requested: "4.0.0" }), "4.0.0");
  assert.equal(nextVersion({ existing, open: ["4.0"], project: "3.0.0", requested: "4.0.0" }), "4.0.0");
  // Only the highest version: an older one that is still open stays refused.
  assert.throws(() => nextVersion({ existing: [...existing, "4.0.1"], open: ["4.0.0"], project: "3.0.0", requested: "4.0.0" }), /must be higher than 4.0.1/);
  // A version that went out, or is with Apple, takes no more builds.
  assert.throws(() => nextVersion({ existing, open: [], project: "3.0.0", requested: "4.0.0" }), /must be higher than 4.0.0.*takes no more builds/);
  // Without a request nothing changes: the patch goes up.
  assert.equal(nextVersion({ existing, open: ["4.0.0"], project: "3.0.0" }), "4.0.1");
});

test("an App Store version is open while its build can still be replaced", () => {
  const v = (versionString, state, field = "appVersionState") => ({ attributes: { versionString, [field]: state } });
  assert.deepEqual(
    openVersions([
      v("3.10.6", "READY_FOR_DISTRIBUTION"),
      v("3.10.7", "WAITING_FOR_REVIEW"),
      v("3.10.8", "IN_REVIEW"),
      v("3.10.9", "PENDING_DEVELOPER_RELEASE"),
      v("4.0.0", "PREPARE_FOR_SUBMISSION"),
      v("4.0.1", "DEVELOPER_REJECTED"),
      v("4.0.2", "REJECTED"),
      v("4.0.3", "METADATA_REJECTED"),
      v("4.0.4", "INVALID_BINARY"),
      v("4.0.5", "READY_FOR_REVIEW"),
      v("4.0.6", "PREPARE_FOR_SUBMISSION", "appStoreState"),
      { attributes: { versionString: "4.0.7" } },
    ]),
    ["4.0.0", "4.0.1", "4.0.2", "4.0.3", "4.0.4", "4.0.5", "4.0.6"],
  );
  // The newer field wins when both are sent.
  assert.deepEqual(openVersions([{ attributes: { versionString: "5.0", appVersionState: "ACCEPTED", appStoreState: "PREPARE_FOR_SUBMISSION" } }]), []);
});

test("the build number is one above every build, dotted ones included", () => {
  assert.equal(nextBuild({ existing: ["23.1", "41.2", "40"], project: "22" }), 42);
  assert.equal(nextBuild({ existing: [], project: "22" }), 23);
});
