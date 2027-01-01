/**
 * Turns at something only a few callers may do at once. Each owner has one
 * turn, held or waited for; a caller with no free turn waits in line, up to
 * a bound, and is told when the wait ran out.
 */
export class Turns {
  private free: number;
  private readonly owners = new Set<string>();
  private readonly line: Array<(got: boolean) => void> = [];

  constructor(
    atOnce: number,
    private readonly waitMs: number,
  ) {
    this.free = atOnce;
  }

  /**
   * A turn for `owner`: the function that gives it back (calling it twice
   * gives it back once), "held" when the owner already has one or waits for
   * one, "busy" when none came free in time.
   */
  async take(owner: string): Promise<(() => void) | "held" | "busy"> {
    if (this.owners.has(owner)) return "held";
    this.owners.add(owner);
    if (this.free > 0) this.free--;
    else if (!(await this.wait())) {
      this.owners.delete(owner);
      return "busy";
    }
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.owners.delete(owner);
      const next = this.line.shift();
      // The turn goes straight to whoever waited longest.
      if (next) next(true);
      else this.free++;
    };
  }

  private wait(): Promise<boolean> {
    return new Promise((resolve) => {
      const mine = (got: boolean) => {
        clearTimeout(timer);
        resolve(got);
      };
      const timer = setTimeout(() => {
        this.line.splice(this.line.indexOf(mine), 1);
        mine(false);
      }, this.waitMs);
      this.line.push(mine);
    });
  }
}
