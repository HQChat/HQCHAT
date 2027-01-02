import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const project = readFileSync(new URL("./HQChat.xcodeproj/project.pbxproj", import.meta.url), "utf8");
const KEY = "INFOPLIST_KEY_ITSAppUsesNonExemptEncryption";

// Both apps ship the same end-to-end encryption, which no exemption covers, so
// every build configuration has to declare it. A NO here is a false statement
// to Apple, and the two targets must never disagree.
test("every app target declares that it uses non-exempt encryption", () => {
  const answers = [...project.matchAll(new RegExp(`${KEY} = (\\w+);`, "g"))].map((m) => m[1]);
  assert.equal(answers.length, 4, "macOS and iOS, Debug and Release");
  assert.deepEqual([...new Set(answers)], ["YES"]);
});
