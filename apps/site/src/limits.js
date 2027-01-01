/**
 * Counting for every limit the site keeps: wrong passwords on the
 * announcement editor, and the report form's reports per address and per day.
 *
 * A limit is a list of uses, each `{ key, limit, ttlS }`: at most `limit`
 * under `key`, and the count starts again `ttlS` seconds after its last use.
 * `take` counts one of each, or none: when any of them is already at its
 * limit, nothing is counted and the answer names the first that is. Checking
 * and counting are one step, so requests that arrive together are counted one
 * after the other and cannot all pass on the same reading.
 *
 * The step runs in a Durable Object (the COUNTERS binding, class `Counters`;
 * infra/terraform/cloudflare.tf), one object per `scope`: an object handles
 * its requests on one thread and its store is read and written without
 * waiting, so nothing else runs between the check and the count. A key-value
 * store cannot do this (a read and a later write are two steps), and the
 * Workers rate-limit binding counts per location, approximately, over 10 or
 * 60 seconds only.
 *
 * When the object cannot be reached the answer is `{ ok: false }` with no
 * `over`: the caller refuses, as it would past the limit.
 */

/** The address the object is called at; only the Worker can call it, so the host is never resolved. */
const COUNTERS_URL = "https://counters.invalid/";
/** How often an object drops the rows whose time has passed. */
const SWEEP_MS = 60 * 1000;

async function ask(env, scope, body) {
  try {
    const counters = env.COUNTERS;
    const res = await counters
      .get(counters.idFromName(scope))
      .fetch(COUNTERS_URL, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) throw Object.assign(new Error("the counters refused"), { name: `status ${res.status}` });
    return await res.json();
  } catch (error) {
    console.error("counters unavailable", error?.name ?? "unknown");
    return { ok: false };
  }
}

/**
 * Counts one use of each of `uses` in `scope`, or none of them.
 * `{ ok: true, counts }` gives each use's count with this one included;
 * `{ ok: false, over }` the index of the first use already at its limit.
 */
export const take = (env, scope, uses) => ask(env, scope, { uses });

/** Forgets the count under `key` in `scope`. */
export const clear = (env, scope, key) => ask(env, scope, { clear: key });

/** The Durable Object behind `take` and `clear`. Its rows are `key → { n, until }`. */
export class Counters {
  constructor(state) {
    this.rows = state.storage.kv;
    this.sweepAt = 0;
  }

  async fetch(request) {
    const body = await request.json();
    if (typeof body.clear === "string") {
      this.rows.delete(body.clear);
      return Response.json({ ok: true });
    }
    return Response.json(this.take(body.uses, Date.now()));
  }

  /** Nothing here waits: the check and the count cannot be separated by another request. */
  take(uses, now) {
    if (now >= this.sweepAt) {
      for (const [key, row] of this.rows.list()) if (row.until <= now) this.rows.delete(key);
      this.sweepAt = now + SWEEP_MS;
    }
    const counts = uses.map(({ key }) => {
      const row = this.rows.get(key);
      return row && row.until > now ? row.n : 0;
    });
    const over = uses.findIndex(({ limit }, i) => counts[i] >= limit);
    if (over !== -1) return { ok: false, over };
    uses.forEach(({ key, ttlS }, i) => {
      counts[i] += 1;
      this.rows.put(key, { n: counts[i], until: now + ttlS * 1000 });
    });
    return { ok: true, counts };
  }
}
