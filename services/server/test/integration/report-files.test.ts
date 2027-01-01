// A report that hands in a file: how many are read at once, and how much is
// stored. The server holds such a body in memory whole while it reads it, and
// the files sit in the database until their report lapses.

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
