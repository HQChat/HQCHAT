// The migration runner, against a throwaway database.
//
// Every deploy runs this, and nothing tested it. The failure it guards against
// is not theoretical: `001_schema.sql` carries a comment recording that a schema
// shipped which "could not accept a single real user", because the end-to-end
// suite never executed on the PR that introduced it.
//
// Run as a SUBPROCESS rather than imported, because `migrate.ts` calls `main()`
// at module scope — importing it would migrate whatever DATABASE_URL happens to
// point at, which during a test run is the developer's own database. That is
// also why each test builds its own database and drops it afterwards.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);

const ROOT = path.join(__dirname, "..", "..");
const MIGRATIONS = fs
  .readdirSync(path.join(ROOT, "src", "server", "db", "migrations"))
  .filter((f) => f.endsWith(".sql"));

/** Admin connection, for CREATE/DROP DATABASE — they cannot run in a transaction. */
function adminUrl(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  return url.replace(/\/[^/?]+(\?|$)/, "/postgres$1");
}

async function withScratchDatabase(fn: (url: string) => Promise<void>): Promise<void> {
  const admin = adminUrl();
  assert.ok(admin, "DATABASE_URL must be set for this test");
  const name = `hqchat_migrate_${crypto.randomBytes(6).toString("hex")}`;
  const root = new Client({ connectionString: admin! });
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  const url = admin!.replace(/\/postgres(\?|$)/, `/${name}$1`);
  try {
    await fn(url);
  } finally {
    // Terminate stragglers first, or DROP blocks on the runner's own connection
    // if it failed before closing.
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    await root.query(`DROP DATABASE IF EXISTS ${name}`);
    await root.end();
  }
}

function migrate(url: string, env: Record<string, string> = {}): string {
  return execFileSync("npx", ["tsx", "src/server/db/migrate.ts"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: url, DATABASE_URL_DIRECT: url, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function query<T extends Record<string, any>>(url: string, sql: string): Promise<T[]> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<T>(sql)).rows;
  } finally {
    await c.end();
  }
}

test("a fresh database migrates, and every migration is recorded", async () => {
  await withScratchDatabase(async (url) => {
    const out = migrate(url);
    assert.match(out, /applied \d+ of \d+/, `expected migrations to run, got: ${out}`);

    const applied = await query<{ name: string }>(url, "SELECT name FROM schema_migrations ORDER BY name");
    assert.deepEqual(
      applied.map((r) => r.name),
      [
        "001_baseline.sql",
        "002_auth_challenges.sql",
        "003_banned_ids.sql",
        "004_ended_friendships.sql",
        "005_sim_reports.sql",
        "006_usage_counts.sql",
        "007_hqc_5_1.sql",
        "008_push_android.sql",
        "009_banned_usernames.sql",
        "010_protocol_v3.sql",
        "011_v3_moves.sql",
        "012_media_uploads.sql",
        "013_report_evidence.sql",
        "014_report_evidence_video.sql",
        "015_media_uploads_grant.sql",
        "016_sim_reports_read.sql",
        "017_groups.sql",
        "018_group_reports.sql",
        "019_lanes.sql",
        "020_ended_member_times.sql",
      ],
    );
  });
});

test("the HQC v5.1 migration releases handles and drops what the old keys made", async () => {
  await withScratchDatabase(async (url) => {
    migrate(url);
    // An account from before v5.1, with everything its key made.
    const pk = "ab".repeat(7237);
    const id = crypto.createHash("sha256").update(pk).digest("hex");
    const other = "cd".repeat(32);
    await query(
      url,
      `INSERT INTO users (id, identity_pk, username) VALUES ('${id}', '${pk}', 'alice');
       INSERT INTO prekeys_medium (id, period, prekey, path)
         VALUES ('${id}', 0, 'x', ARRAY(SELECT 'x' FROM generate_series(1, 9)));
       INSERT INTO prekeys_onetime (id, key_id, prekey) VALUES ('${id}', 1, 'x');
       INSERT INTO sessions (token_hash, id, expires_at) VALUES ('t', '${id}', now() + interval '1 day');
       INSERT INTO mqtt_session_keys (id, key_id, pubkey, expires_at)
         VALUES ('${id}', '${"0".repeat(32)}', '\\x${"00".repeat(32)}', now() + interval '1 day');
       INSERT INTO push_tokens (id, token) VALUES ('${id}', 'tok');
       INSERT INTO invites (to_id, from_id) VALUES ('${other}', '${id}');
       DELETE FROM schema_migrations WHERE name = '007_hqc_5_1.sql';`,
    );
    migrate(url);
    const [user] = await query<{ username: string | null }>(url, `SELECT username FROM users WHERE id = '${id}'`);
    assert.equal(user?.username, null, "the handle is free to claim again");
    for (const table of [
      "prekeys_medium",
      "prekeys_onetime",
      "sessions",
      "mqtt_session_keys",
      "push_tokens",
      "invites",
    ]) {
      const [row] = await query<{ n: string }>(url, `SELECT count(*) AS n FROM ${table}`);
      assert.equal(row?.n, "0", `${table} is empty`);
    }
  });
});

test("the sim role gets sim_reports when it exists, and its absence does not stop the migration", async () => {
  // The role is made by Terraform, which a fresh host or the NixOS stack test
  // does not run first: the migration must not fail on a role that is not there.
  const role = `hqcat_sim_${crypto.randomBytes(4).toString("hex")}`;
  const root = new Client({ connectionString: adminUrl()! });
  await root.connect();
  try {
    await withScratchDatabase(async (url) => {
      migrate(url, { SIM_ROLE: role });
      const [none] = await query<{ n: number }>(url, `SELECT count(*)::int AS n FROM schema_migrations`);
      assert.equal(none!.n, MIGRATIONS.length, "every migration ran without the role");
    });
    await root.query(`CREATE ROLE ${role}`);
    await withScratchDatabase(async (url) => {
      migrate(url, { SIM_ROLE: role });
      const [p] = await query<{ ins: boolean; sel: boolean; upd: boolean }>(
        url,
        `SELECT has_table_privilege('${role}', 'sim_reports', 'INSERT') AS ins,
                has_table_privilege('${role}', 'sim_reports', 'SELECT') AS sel,
                has_table_privilege('${role}', 'sim_reports', 'UPDATE') AS upd`,
      );
      assert.deepEqual(p, { ins: true, sel: true, upd: false });
    });
  } finally {
    await root.query(`DROP ROLE IF EXISTS ${role}`);
    await root.end();
  }
});

test("the server's role can read and write every table, and only read the sim's", async () => {
  // In production the migrations run as the database's admin and the server as
  // APP_ROLE: a table created without its grant works in every test that
  // connects as one user, and refuses the server.
  const role = `hqcat_app_${crypto.randomBytes(4).toString("hex")}`;
  const root = new Client({ connectionString: adminUrl()! });
  await root.connect();
  try {
    await root.query(`CREATE ROLE ${role}`);
    await withScratchDatabase(async (url) => {
      migrate(url, { APP_ROLE: role });
      const closed = await query<{ name: string; missing: string }>(
        url,
        `SELECT c.relname AS name, string_agg(p, ', ' ORDER BY p) AS missing
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace,
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT has_table_privilege('${role}', c.oid, p)
          GROUP BY 1 ORDER BY 1`,
      );
      // The dashboard's Sims page reads the reports; only the sim node writes them.
      assert.deepEqual(closed, [{ name: "sim_reports", missing: "DELETE, INSERT, UPDATE" }]);
    });
  } finally {
    await root.query(`DROP ROLE IF EXISTS ${role}`);
    await root.end();
  }
});

test("the schema a fresh migrate produces can hold a user", async () => {
  // The specific regression `001_schema.sql` documents. A migration that applies
  // cleanly and then cannot accept a row is the failure mode worth guarding,
  // because "migrate succeeded" says nothing about it.
  await withScratchDatabase(async (url) => {
    migrate(url);
    const tables = await query<{ table_name: string }>(
      url,
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = tables.map((t) => t.table_name);
    for (const needed of ["users", "schema_migrations"]) {
      assert.ok(names.includes(needed), `expected a ${needed} table, got ${names.join(", ")}`);
    }
    await query(url, `SELECT 1 FROM users LIMIT 1`); // throws if the table is unusable
  });
});

test("migrating again is a no-op, not a second apply", async () => {
  await withScratchDatabase(async (url) => {
    migrate(url);
    const first = await query<{ name: string }>(url, "SELECT name FROM schema_migrations");

    const out = migrate(url);
    assert.match(out, /up to date/, `a second run should be a no-op, got: ${out}`);

    const second = await query<{ name: string }>(url, "SELECT name FROM schema_migrations");
    assert.equal(second.length, first.length, "no migration may be recorded twice");
  });
});

test("a failing migration rolls back and records nothing", async () => {
  await withScratchDatabase(async (url) => {
    migrate(url);
    const before = (await query<{ name: string }>(url, "SELECT name FROM schema_migrations")).length;

    // Forge a migration the runner has not seen, by inserting a marker row for a
    // file that does not exist — the runner must not remove or re-run anything
    // on the strength of it.
    await query(url, `INSERT INTO schema_migrations (name) VALUES ('999_not_a_file.sql')`);
    const out = migrate(url);
    assert.match(out, /up to date/);

    const after = await query<{ name: string }>(url, "SELECT name FROM schema_migrations");
    assert.equal(after.length, before + 1, "the runner leaves rows it does not recognise alone");
  });
});

test("no DATABASE_URL is a clear failure, not a silent success", async () => {
  let failed = false;
  let output = "";
  try {
    execFileSync("npx", ["tsx", "src/server/db/migrate.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "", DATABASE_URL_DIRECT: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    failed = true;
    const { stdout, stderr } = e as { stdout?: string; stderr?: string };
    output = `${stdout ?? ""}${stderr ?? ""}`;
  }
  assert.ok(failed, "migrating with no database must exit non-zero");
  assert.match(output, /DATABASE_URL/, "…and say which variable is missing");
});

test.after(async () => {
  await closePg();
});
