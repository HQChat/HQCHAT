import { logger } from "@hqchat/common/logger";
import { setting } from "../limits";
import { one, tx } from "./pg";

/** One-time prekeys kept per account; an upload past it drops the oldest. */
const ONETIME_POOL_MAX = 32;
/**
 * One-time prekeys kept across every account (each is about 14.5 kB). Past
 * it, uploads still store medium-term keys but no one-time keys.
 */
const ONETIME_TOTAL_MAX = setting("PREKEY_ONETIME_TOTAL_MAX", 250_000);

let storageCheck = { at: 0, full: false };

/**
 * Whether the one-time table is past ONETIME_TOTAL_MAX, from the planner's
 * row estimate (no table scan), re-read at most once a minute.
 */
async function oneTimeStorageFull(): Promise<boolean> {
  if (Date.now() - storageCheck.at < 60_000) return storageCheck.full;
  const row = await one<{ n: string }>(
    `SELECT greatest(reltuples, 0)::bigint::text AS n FROM pg_class WHERE oid = 'prekeys_onetime'::regclass`,
  );
  const full = Number(row?.n ?? 0) >= ONETIME_TOTAL_MAX;
  if (full) logger.error(`[prekeys] one-time prekey storage is past ${ONETIME_TOTAL_MAX} rows; storing none`);
  storageCheck = { at: Date.now(), full };
  return full;
}

/** A medium-term prekey for one period, with its path to the owner's prekey root. */
export interface MediumPrekey {
  index: number;
  prekey: string;
  path: string[];
}

/**
 * Prekey bundles: a medium-term prekey per weekly period, checked against the
 * owner's prekey root before it is stored, and a pool of one-time prekeys.
 */
export const prekeys = {
  ONETIME_POOL_MAX,

  /**
   * Stores medium-term prekeys by period (a period already stored keeps the
   * new upload: both are on the same schedule) and drops those before
   * `keepFrom`, then adds one-time prekeys (existing ids are kept), keeping
   * the newest ONETIME_POOL_MAX. Returns how many one-time keys were offered
   * for storage: none while total storage is full.
   */
  async putPrekeyBundle(
    ownerId: string,
    medium: MediumPrekey[],
    oneTime: Array<{ id: number; prekey: string }>,
    keepFrom: number,
  ): Promise<number> {
    const store = oneTime.length > 0 && !(await oneTimeStorageFull());
    await tx(async (c) => {
      for (const m of medium) {
        await c.query(
          `INSERT INTO prekeys_medium (id, period, prekey, path) VALUES ($1, $2, $3, $4)
           ON CONFLICT (id, period) DO UPDATE SET prekey = EXCLUDED.prekey, path = EXCLUDED.path`,
          [ownerId, m.index, m.prekey, m.path],
        );
      }
      await c.query(`DELETE FROM prekeys_medium WHERE id = $1 AND period < $2`, [ownerId, keepFrom]);
      if (!store) return;
      await c.query(
        `INSERT INTO prekeys_onetime (id, key_id, prekey)
         SELECT $1, * FROM unnest($2::int[], $3::text[])
         ON CONFLICT (id, key_id) DO NOTHING`,
        [ownerId, oneTime.map((k) => k.id), oneTime.map((k) => k.prekey)],
      );
      await c.query(
        `DELETE FROM prekeys_onetime
          WHERE id = $1
            AND key_id NOT IN (SELECT key_id FROM prekeys_onetime WHERE id = $1
                                ORDER BY created_at DESC, key_id DESC LIMIT $2)`,
        [ownerId, ONETIME_POOL_MAX],
      );
    });
    return store ? oneTime.length : 0;
  },

  /**
   * The bundle an initiator needs: the medium-term prekey of `period`, with
   * its path, plus one one-time prekey (consumed exactly once) while any
   * remain and `takeOneTime` allows. Null when that period is not published.
   */
  async claimPrekey(
    ownerId: string,
    period: number,
    takeOneTime = true,
  ): Promise<{ medium: MediumPrekey; oneTime: { id: number; prekey: string } | null } | null> {
    const row = await one<{ prekey: string; path: string[] }>(
      `SELECT prekey, path FROM prekeys_medium WHERE id = $1 AND period = $2`,
      [ownerId, period],
    );
    if (!row) return null;
    const medium = { index: period, prekey: row.prekey, path: row.path };
    if (!takeOneTime) return { medium, oneTime: null };
    const oneTime = await one<{ key_id: number; prekey: string }>(
      `DELETE FROM prekeys_onetime
        WHERE ctid = (SELECT ctid FROM prekeys_onetime WHERE id = $1 ORDER BY key_id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING key_id, prekey`,
      [ownerId],
    );
    return { medium, oneTime: oneTime ? { id: oneTime.key_id, prekey: oneTime.prekey } : null };
  },

  async countOneTimePrekeys(ownerId: string): Promise<number> {
    const row = await one<{ n: number }>(`SELECT count(*)::int AS n FROM prekeys_onetime WHERE id = $1`, [ownerId]);
    return row?.n ?? 0;
  },

  /** Highest one-time prekey id on file, or null when the pool is empty. */
  async maxOneTimePrekeyId(ownerId: string): Promise<number | null> {
    const row = await one<{ key_id: number | null }>(
      `SELECT max(key_id) AS key_id FROM prekeys_onetime WHERE id = $1`,
      [ownerId],
    );
    return row?.key_id ?? null;
  },
};
