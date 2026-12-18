import { createHash, randomBytes } from "node:crypto";
import { DB, type IdentityRecord } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { peerIdOfRecordFields } from "../reference/protocol/identity";
import { leaf, PREKEY_COUNT, path, period, root, tree } from "../reference/protocol/prekey-schedule";

/** A week boundary: where the test identities' prekey schedules start. */
export const TEST_EPOCH = 1_789_603_200;

/**
 * A v3 identity record for a test key and the id it is the digest of. The
 * root stands in for a prekey tree (sha256 of the key), which is all the
 * database checks; tests that upload prekeys build a real tree.
 */
export function testIdentity(publicKey: string, prekeyRoot?: string): { id: string; record: IdentityRecord } {
  const root = prekeyRoot ?? createHash("sha256").update(publicKey, "hex").digest("hex");
  const record = { publicKey, prekeyRoot: root, epoch: TEST_EPOCH };
  const id = peerIdOfRecordFields(Buffer.from(publicKey, "hex"), Buffer.from(root, "hex"), TEST_EPOCH);
  return { id, record };
}

/** Records a test key's identity and, when given, its username, bypassing the reserved-name rules; returns its id. */
export async function createUser(publicKey: string, username?: string): Promise<string> {
  const { id, record } = testIdentity(publicKey);
  await DB.ensureUser(id, record);
  if (username) await q(`UPDATE users SET username = $2 WHERE id = $1`, [id, username]);
  return id;
}

/** A deterministic 64-hex topic id for a pair of clients. */
export function topicId(a: string, b: string): string {
  return createHash("sha256").update([a, b].sort().join("")).digest("hex");
}

/**
 * A stand-in prekey schedule: 512 keys of the real size, derived from a tag
 * (no HQC), and the real tree over them, so uploads carry proofs the server
 * accepts against `root`.
 */
export class TestSchedule {
  private readonly levels: Buffer[][];
  constructor(private readonly tag: Buffer = randomBytes(16)) {
    this.levels = tree(Array.from({ length: PREKEY_COUNT }, (_, i) => leaf(i, this.key(i))!));
  }

  /** Period i's stand-in public key, 7237 bytes. */
  key(i: number): Buffer {
    const index = Buffer.alloc(4);
    index.writeUInt32BE(i);
    const block = createHash("sha256").update(this.tag).update(index).digest();
    return Buffer.concat(Array.from({ length: 227 }, () => block)).subarray(0, 7237);
  }

  /** The prekey root, hex. */
  get root(): string {
    return root(this.levels).toString("hex");
  }

  /** What `POST /prekeys` carries for period i. */
  entry(i: number): { index: number; prekey: string; path: string[] } {
    return { index: i, prekey: this.key(i).toString("hex"), path: path(this.levels, i).map((h) => h.toString("hex")) };
  }
}

/** The period the server's clock is in under TEST_EPOCH. */
export function currentPeriod(now = Date.now()): number {
  const p = period(TEST_EPOCH, Math.floor(now / 1000));
  if (p === null) throw new Error("the clock is before TEST_EPOCH");
  return p;
}
