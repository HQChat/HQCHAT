/**
 * Lets one call per key through per window. A call that comes inside a key's
 * window is held to the window's end, and every call held for that key
 * becomes one: for a message that only says "something changed", the last
 * one is the only one that matters, and it is never dropped.
 */
export class Paced {
  /** When each key may go again. */
  private readonly free = new Map<string, number>();
  private readonly held = new Set<string>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `send` now, or once when `key`'s window ends; true when it ran now. */
  run(key: string, send: () => void): boolean {
    const now = this.now();
    const free = this.free.get(key) ?? 0;
    if (now >= free) {
      this.forget(now);
      this.free.set(key, now + this.windowMs);
      send();
      return true;
    }
    if (!this.held.has(key)) {
      this.held.add(key);
      setTimeout(() => {
        this.held.delete(key);
        this.free.set(key, this.now() + this.windowMs);
        send();
      }, free - now).unref();
    }
    return false;
  }

  /** Drops the keys whose window is over, once there are many: the map holds who was reached lately, no more. */
  private forget(now: number): void {
    if (this.free.size < 4096) return;
    for (const [key, free] of this.free) if (free <= now) this.free.delete(key);
  }
}
