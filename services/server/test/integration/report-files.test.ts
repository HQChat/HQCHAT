// A report that hands in a file: how many are read at once, and how much is
// stored. The server holds such a body in memory whole while it reads it, and
// the files sit in the database until their report lapses. A report can also
// name a blob its account uploaded, which the server then reads from the
// storage itself.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as http from "node:http";
import { after, before, test } from "node:test";
import { setLogLevel } from "@hqchat/common/logger";
import { q } from "../../src/server/db/pg";
import { portOf } from "../helpers/http";
import { closePg, requirePg } from "../pg-helper";

// Read when the routes are loaded: one large body at a time, a short wait,
// and a day's allowance two small files fill.
const MIB = 1024 * 1024;
process.env.REPORT_BODIES_AT_ONCE = "1";
process.env.REPORT_BODY_WAIT_MS = "300";
process.env.REPORT_EVIDENCE_BYTES_PER_DAY = String(3 * MIB);

const { createApiHandler } = require("../../src/server/api") as typeof import("../../src/server/api");
const { MEDIA } = require("../../src/server/media") as typeof import("../../src/server/media");
const { DB } = require("../../src/server/db/api") as typeof import("../../src/server/db/api");
const { TestSchedule, testIdentity } = require("../helpers/fixtures") as typeof import("../helpers/fixtures");

setLogLevel("silent");

const server = http.createServer(createApiHandler());
const created: string[] = [];

before(async () => {
  await requirePg();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});

after(async () => {
  server.close();
  const ids = [...new Set(created)];
  for (const sql of [
    `DELETE FROM reports WHERE reporter_id = ANY($1::text[]) OR reported_id = ANY($1::text[])`,
    `DELETE FROM media_uploads WHERE uploader_id = ANY($1::text[])`,
    `DELETE FROM sessions WHERE id = ANY($1::text[])`,
    `DELETE FROM friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM users WHERE id = ANY($1::text[])`,
  ]) {
    await q(sql, [ids]);
  }
  await q(`DELETE FROM rate_counters WHERE key = ANY($1::text[])`, [ids.map((id) => `report:day:${id}`)]);
  await closePg();
});

interface Account {
  id: string;
  token: string;
}

async function account(): Promise<Account> {
  const { id, record } = testIdentity(crypto.randomBytes(64).toString("hex"), new TestSchedule().root);
  await DB.ensureUser(id, record);
  await DB.setUsername(id, `t${crypto.randomBytes(6).toString("hex")}`);
  created.push(id);
  return { id, token: await DB.mintSessionToken(id) };
}

/** Two friends and the conversation they share. */
async function pair(): Promise<{ a: Account; b: Account; conversation: string }> {
  const [a, b] = [await account(), await account()];
  await DB.createFriendship(a.id, b.id);
  const topics = await DB.getFriendshipTopics(a.id, b.id);
  return { a, b, conversation: topics!.convoId };
}

const sealed = (bytes: number) => Buffer.concat([Buffer.from("HQCR\x01", "latin1"), crypto.randomBytes(bytes - 5)]);

/** The body of a report by one of `p` about the other, with a sealed file of `bytes` when given. */
function reportOf(p: { a: Account; b: Account; conversation: string }, from: Account, bytes?: number): Buffer {
  const peer = from.id === p.a.id ? p.b.id : p.a.id;
  return Buffer.from(
    JSON.stringify({
      conversation: p.conversation,
      peer,
      category: "spam",
      ...(bytes ? { evidence: sealed(bytes).toString("base64") } : {}),
    }),
  );
}

interface Sent {
  /** Sends what is left of the body. */
  finish: () => void;
  reply: Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>;
}

/** Posts `payload` as `from`'s report; with `hold`, all but its last bytes, the rest on `finish`. */
function post(from: Account, payload: Buffer, hold = false): Sent {
  let finish = () => {};
  const reply = new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request(
      {
        port: portOf(server),
        host: "127.0.0.1",
        method: "POST",
        path: "/report",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
          authorization: `Bearer ${from.token}`,
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d: Buffer) => parts.push(d));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(parts).toString("utf8")),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    if (!hold) return void req.end(payload);
    req.write(payload.subarray(0, payload.length - 8));
    finish = () => req.end(payload.subarray(payload.length - 8));
  });
  return { finish, reply };
}

// The bucket: what it holds under each blob id, what it was asked for, and
// how it answers when it does not simply serve.
const bucket = new Map<string, Buffer>();
const asked: string[] = [];
const removed: string[] = [];
let storage: "up" | "down" | "refuses deletes" | "breaks on delete" = "up";
const CONFIG = {
  r2: { endpoint: "https://r2.test", bucket: "media-test", accessKeyId: "k", secretAccessKey: "s" },
  publicBase: "https://media.test",
  uploadKey: Buffer.alloc(32, 9),
  maxBytes: 8 * MIB,
  uploadsPerDay: 100,
  bytesPerDay: 100 * MIB,
  uploadUrlSeconds: 900,
  deleteAttemptsPerHour: 3,
};
MEDIA.getObject = async (_config, key, bytes) => {
  asked.push(key);
  if (storage === "down") return null;
  const held = bucket.get(key);
  if (!held) return "missing";
  return held.length === bytes ? held : null;
};
MEDIA.deleteObject = async (_config, key) => {
  if (storage === "breaks on delete") throw new Error("the storage hung up");
  if (storage === "refuses deletes") return false;
  removed.push(key);
  bucket.delete(key);
  return true;
};

test.beforeEach(() => {
  MEDIA.config = { ...CONFIG };
  storage = "up";
  asked.length = 0;
  removed.length = 0;
});

/** An upload slot `owner` was given for `file`, which the bucket holds when `uploaded`. */
async function slot(owner: Account, file: Buffer, uploaded = true): Promise<string> {
  const blobId = crypto.randomBytes(32).toString("hex");
  await DB.recordMediaUpload({
    blobId,
    uploaderId: owner.id,
    sha256: crypto.createHash("sha256").update(file).digest("hex"),
    size: file.length,
    deleteHash: crypto.randomBytes(32),
  });
  if (uploaded) bucket.set(blobId, file);
  return blobId;
}

/** A report by `p.a` about `p.b` that names `blobId` as its file, with `more` fields. */
const naming = (p: { a: Account; b: Account; conversation: string }, blobId: unknown, more: object = {}) =>
  Buffer.from(
    JSON.stringify({ conversation: p.conversation, peer: p.b.id, category: "spam", evidenceBlob: blobId, ...more }),
  );

const deletedAt = async (blobId: string) =>
  (await q<{ at: Date | null }>(`SELECT deleted_at AS at FROM media_uploads WHERE blob_id = $1`, [blobId])).rows[0]?.at;

const stored = async (id: string) =>
  (await q<{ n: number | null }>(`SELECT octet_length(media_evidence) AS n FROM reports WHERE id = $1::uuid`, [id]))
    .rows[0]?.n;

test("one large report is read at a time: the same account is refused, another waits and then is told to come back", async () => {
  const [p1, p2] = [await pair(), await pair()];
  const first = post(p1.a, reportOf(p1, p1.a, MIB), true);
  // The server holds the turn from the moment it sees the request.
  await new Promise((r) => setTimeout(r, 100));

  const same = await post(p1.a, reportOf(p1, p1.a, MIB)).reply;
  assert.deepEqual([same.status, same.body], [429, { error: "RATE_LIMITED", limit: 1 }]);

  const started = Date.now();
  const other = await post(p2.a, reportOf(p2, p2.a, MIB)).reply;
  assert.deepEqual([other.status, other.body], [503, { error: "BUSY" }]);
  assert.ok(Date.now() - started >= 250, "it waited for the turn before it was sent away");

  // A report with no file in it waits for nobody.
  const small = await post(p2.a, reportOf(p2, p2.a)).reply;
  assert.equal(small.status, 200);

  first.finish();
  const done = await first.reply;
  assert.equal(done.status, 200);
  assert.equal(await stored(done.body.id), MIB);

  // The turn is back: the one sent away gets through now, and so does the first account again.
  assert.equal((await post(p2.a, reportOf(p2, p2.a, MIB)).reply).status, 200);
  assert.equal((await post(p1.a, reportOf(p1, p1.a, MIB)).reply).status, 200);
});

test("a large report that fails gives its turn back", async () => {
  const p = await pair();
  const broken = Buffer.concat([reportOf(p, p.a, MIB), Buffer.from("}")]);
  assert.equal((await post(p.a, broken).reply).status, 400);
  assert.equal((await post(p.a, reportOf(p, p.a, MIB)).reply).status, 200);
});

test("past an account's allowance for the day the report is filed without its file", async () => {
  const p = await pair();
  const lines: string[] = [];
  const saved = console.warn;
  setLogLevel("warn");
  console.warn = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    const one = await post(p.a, reportOf(p, p.a, 2 * MIB)).reply;
    assert.equal(await stored(one.body.id), 2 * MIB);
    const two = await post(p.a, reportOf(p, p.a, 2 * MIB)).reply;
    assert.equal(two.status, 200, "the report itself is kept");
    assert.equal(await stored(two.body.id), null, "its file is not");
    assert.ok(
      lines.some((l) => l.includes(`file not kept for ${two.body.id}`)),
      lines.join("\n"),
    );
    // What still fits is kept, and the other side's allowance is its own.
    const three = await post(p.a, reportOf(p, p.a, MIB)).reply;
    assert.equal(await stored(three.body.id), MIB);
    const theirs = await post(p.b, reportOf(p, p.b, 2 * MIB)).reply;
    assert.equal(await stored(theirs.body.id), 2 * MIB);
  } finally {
    console.warn = saved;
    setLogLevel("silent");
  }
});

test("the store of reported files has a size, whoever hands them in", async () => {
  const p = await pair();
  const before = Number(
    (await q<{ n: string }>(`SELECT COALESCE(SUM(octet_length(media_evidence)), 0)::text AS n FROM reports`)).rows[0]!
      .n,
  );
  const day = 10 * MIB;
  assert.equal(await DB.evidenceRoom(p.a.id, MIB, day, before + MIB), "ok");
  assert.equal(await DB.evidenceRoom(p.a.id, MIB, day, before + MIB - 1), "store");
  const filed = await post(p.a, reportOf(p, p.a, MIB)).reply;
  assert.equal(await stored(filed.body.id), MIB);
  assert.equal(await DB.evidenceRoom(p.b.id, MIB, day, before + MIB), "store", "another account meets the same wall");
  assert.equal(await DB.evidenceRoom(p.a.id, MIB, MIB, before + 10 * MIB), "reporter");
  // A file handed in more than a day ago is not counted against its reporter.
  await q(`UPDATE reports SET created_at = now() - interval '25 hours' WHERE id = $1::uuid`, [filed.body.id]);
  assert.equal(await DB.evidenceRoom(p.a.id, MIB, MIB, before + 10 * MIB), "ok");
});

test("a report names the file it uploaded: the server reads it from the storage, keeps it and takes it out of there", async () => {
  const p = await pair();
  const file = sealed(MIB);
  const blobId = await slot(p.a, file);
  const done = await post(p.a, naming(p, blobId)).reply;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const kept = await q<{ f: Buffer }>(`SELECT media_evidence AS f FROM reports WHERE id = $1::uuid`, [done.body.id]);
  assert.ok(kept.rows[0]!.f.equals(file), "the file as it was uploaded");
  assert.deepEqual([asked, removed], [[blobId], [blobId]]);
  assert.ok(await deletedAt(blobId), "and the log says the blob is gone");
  // It was handed in once: a second report cannot name it.
  const again = await post(p.a, naming(p, blobId)).reply;
  assert.deepEqual([again.status, again.body.error], [400, "INVALID_FIELD"]);
  assert.equal(asked.length, 1, "nothing is read for it");
});

test("a report names only a blob its own account uploaded, and does not also carry a file", async () => {
  const p = await pair();
  const theirs = await slot(p.b, sealed(MIB));
  for (const body of [
    naming(p, theirs),
    naming(p, crypto.randomBytes(32).toString("hex")),
    naming(p, "not a blob id"),
    naming(p, await slot(p.a, sealed(MIB)), { evidence: sealed(64).toString("base64") }),
  ]) {
    const r = await post(p.a, body).reply;
    assert.deepEqual([r.status, r.body.error], [400, "INVALID_FIELD"], body.toString("utf8").slice(0, 200));
  }
  assert.deepEqual([asked, removed], [[], []], "the storage is not asked");
  // A file too large to be a reported one is refused by its logged size alone.
  const huge = crypto.randomBytes(32).toString("hex");
  await DB.recordMediaUpload({
    blobId: huge,
    uploaderId: p.a.id,
    sha256: "0".repeat(64),
    size: 64 * MIB + 64 * 1024 + 1,
    deleteHash: crypto.randomBytes(32),
  });
  assert.equal((await post(p.a, naming(p, huge)).reply).status, 400);
  assert.deepEqual(asked, []);
  // A null is no name at all: the report is filed with no file.
  const none = await post(p.a, naming(p, null)).reply;
  assert.equal(none.status, 200);
  assert.equal(await stored(none.body.id), null);
});

test("a named file that is not there yet, or cannot be read, can be handed in again", async () => {
  const p = await pair();
  const file = sealed(MIB);
  const blobId = await slot(p.a, file, false);
  const early = await post(p.a, naming(p, blobId)).reply;
  assert.deepEqual([early.status, early.body], [409, { error: "FILE_NOT_UPLOADED" }]);
  bucket.set(blobId, file);
  storage = "down";
  const down = await post(p.a, naming(p, blobId)).reply;
  assert.deepEqual([down.status, down.body], [502, { error: "STORAGE_UNAVAILABLE" }]);
  assert.deepEqual(removed, [], "the blob stays for the next try");
  assert.equal(await deletedAt(blobId), null);
  storage = "up";
  const done = await post(p.a, naming(p, blobId)).reply;
  assert.equal(done.status, 200);
  assert.equal(await stored(done.body.id), MIB);
  // With no bucket configured there is nothing to read from.
  const other = await slot(p.a, sealed(1024));
  MEDIA.config = null;
  const off = await post(p.a, naming(p, other)).reply;
  assert.deepEqual([off.status, off.body], [503, { error: "MEDIA_DISABLED" }]);
});

test("a named blob that is not what its slot was signed for, or no sealed report, is refused and removed", async () => {
  const p = await pair();
  // Not the bytes the slot fixed.
  const swapped = await slot(p.a, sealed(2048));
  bucket.set(swapped, sealed(2048));
  // The right bytes, which are no sealed report.
  const plain = await slot(p.a, crypto.randomBytes(2048));
  for (const blobId of [swapped, plain]) {
    const r = await post(p.a, naming(p, blobId)).reply;
    assert.deepEqual([r.status, r.body], [400, { error: "INVALID_FIELD" }]);
    assert.ok(await deletedAt(blobId));
  }
  assert.deepEqual(removed, [swapped, plain]);
  const count = await q<{ n: string }>(`SELECT count(*)::text AS n FROM reports WHERE reporter_id = $1`, [p.a.id]);
  assert.equal(count.rows[0]!.n, "0", "no report is filed for them");
});

test("a named file waits its turn with the large bodies, and the day's allowance counts it", async () => {
  const [p1, p2] = [await pair(), await pair()];
  const first = post(p1.a, reportOf(p1, p1.a, MIB), true);
  await new Promise((r) => setTimeout(r, 100));
  const mine = await slot(p1.a, sealed(MIB));
  const same = await post(p1.a, naming(p1, mine)).reply;
  assert.deepEqual([same.status, same.body], [429, { error: "RATE_LIMITED", limit: 1 }]);
  const theirs = await slot(p2.a, sealed(MIB));
  const other = await post(p2.a, naming(p2, theirs)).reply;
  assert.deepEqual([other.status, other.body], [503, { error: "BUSY" }]);
  assert.deepEqual(asked, [], "neither was read");
  first.finish();
  assert.equal((await first.reply).status, 200);
  // The turn is back. p1 has one MiB stored today of its three: two more fit, a third does not.
  assert.equal((await post(p1.a, naming(p1, mine)).reply).status, 200);
  assert.equal((await post(p1.a, naming(p1, await slot(p1.a, sealed(MIB)))).reply).status, 200);
  const past = await slot(p1.a, sealed(MIB));
  asked.length = 0;
  const filed = await post(p1.a, naming(p1, past)).reply;
  assert.equal(filed.status, 200, "the report stands");
  assert.equal(await stored(filed.body.id), null, "without its file");
  assert.deepEqual(asked, [], "which was not read");
  assert.ok(await deletedAt(past), "and is gone from the storage");
});

test("a storage that will not delete leaves the report filed and the blob to the bucket's expiry", async () => {
  const p = await pair();
  for (const mood of ["refuses deletes", "breaks on delete"] as const) {
    const blobId = await slot(p.a, sealed(1024));
    storage = mood;
    const lines: string[] = [];
    const saved = console.warn;
    setLogLevel("warn");
    console.warn = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      const done = await post(p.a, naming(p, blobId)).reply;
      assert.equal(done.status, 200, mood);
      assert.equal(await stored(done.body.id), 1024);
      assert.equal(await deletedAt(blobId), null, "not marked gone while it is there");
      assert.equal(
        lines.some((l) => l.includes("was not removed")),
        mood === "breaks on delete",
        lines.join("\n"),
      );
    } finally {
      console.warn = saved;
      setLogLevel("silent");
    }
  }
  // With the bucket's settings gone there is nothing to ask.
  const p2 = await pair();
  const bad = await slot(p2.a, crypto.randomBytes(512));
  const realGet = MEDIA.getObject;
  MEDIA.getObject = async (config, key, bytes) => {
    const got = await realGet(config, key, bytes);
    MEDIA.config = null;
    return got;
  };
  try {
    assert.equal((await post(p2.a, naming(p2, bad)).reply).status, 400);
    assert.equal(await deletedAt(bad), null);
  } finally {
    MEDIA.getObject = realGet;
  }
});
