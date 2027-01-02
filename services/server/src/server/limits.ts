/**
 * A positive whole number from `env`, or `fallback` when the setting is unset
 * or empty. Any other value is an error, thrown where the setting is read,
 * which for a limit is when its module loads: the server does not start.
 * Read without a check, a mistyped limit is NaN, every comparison with NaN is
 * false, and the limit either never applies or refuses everyone.
 */
export function positive(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/** `positive`, read from the process's environment. */
export const setting = (name: string, fallback: number): number => positive(process.env, name, fallback);
