// The core addon as the server loads it (src/common/core.ts): the declared
// exports match the addon's, and HQC gives the shipped known answers.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CORE_EXPORTS, core } from "../../src/common/core";
import { HQC_REVISION } from "../reference/protocol/hqc";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("the declared exports are exactly the addon's", () => {
  assert.deepEqual(Object.keys(core).sort(), [...CORE_EXPORTS].sort());
});

test("the addon's HQC revision is the reference client's", () => {
  assert.equal(core.HQC_REVISION, HQC_REVISION);
});

test("HQC through the addon matches the shipped known answers", () => {
  const { pk, sk } = core.hqcKeypairFromSeed(Buffer.from(Array.from({ length: 32 }, (_, i) => i)));
  assert.equal(sha(pk), "4c8522217455b64e743e8a61436869dc1e4d8f971dd22e01d777425896449882");
  assert.equal(sha(sk), "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd");
  const { ct, ss } = core.hqcEncapsulate(pk);
  assert.ok(core.hqcDecapsulate(sk, ct).equals(ss));
});
