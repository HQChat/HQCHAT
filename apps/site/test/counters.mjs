/**
 * Stand-ins the tests share for what Cloudflare gives the Worker: the KV
 * namespace that holds the announcement, and the Durable Object namespace
 * that holds the counters (src/limits.js).
 */

/** One turn of the event loop: what a call to another machine costs at the least. */
const trip = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A Workers KV namespace in memory. As with the real one, every call is a trip
 * to another machine, so other requests run before it answers, and a key
 * written with `expirationTtl` is gone once that many seconds have passed.
 */
export function memoryKv() {
  const rows = new Map();
  const live = (k) => {
    const row = rows.get(k);
    if (row && row.until <= Date.now()) rows.delete(k);
    return rows.get(k);
  };
  return {
    get: async (k) => {
      await trip();
      return live(k)?.value ?? null;
    },
    put: async (k, value, options) => {
      await trip();
      rows.set(k, { value, until: options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : Infinity });
    },
    delete: async (k) => {
      await trip();
      rows.delete(k);
    },
  };
}

/**
 * A Durable Object namespace in memory, running the Worker's own class: one
 * object per name, each with its own synchronous key-value store, as
 * `state.storage.kv` is. A call is a trip to the object, and requests to one
 * object are delivered as they come and may interleave wherever the class
 * awaits, as in the runtime. `stores` holds each object's rows by the object's
 * name.
 */
export function memoryCounters(Counters) {
  const objects = new Map();
  const stores = new Map();
  const object = (name) => {
    if (!objects.has(name)) {
      const rows = new Map();
      const kv = {
        get: (k) => rows.get(k),
        put: (k, v) => {
          rows.set(k, v);
        },
        delete: (k) => rows.delete(k),
        list: () => [...rows.entries()],
      };
      stores.set(name, rows);
      objects.set(name, new Counters({ storage: { kv } }));
    }
    return objects.get(name);
  };
  return {
    stores,
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (url, init) => {
        await trip();
        return object(name).fetch(new Request(url, init));
      },
    }),
  };
}
