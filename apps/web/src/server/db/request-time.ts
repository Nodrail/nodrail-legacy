import "server-only";
import type { EntityManager } from "typeorm";
import type { AppError } from "./context";

/** How much longer than its request a statement may be let wait. */
const SLACK_MS = 100;

/**
 * The one time limit of a request whose caller waits only so long, from its
 * arrival: every wait in it counts, for a turn, for a connection and for
 * each lock. When it is over the caller is answered at once, and the work
 * still going on, which nobody waits for, can't commit any more.
 */
export class RequestTime {
  private readonly ends: number;
  /** Over, and answered so. */
  private over = false;
  /** Committing: what it did stands, so its own answer is waited for. */
  private committing = false;
  /** The statement limit its transaction has now. */
  private allowed = Infinity;

  constructor(
    ms: number,
    /** What the caller is told when the time is over. */
    readonly late: () => AppError,
  ) {
    this.ends = performance.now() + ms;
  }

  /** Whole milliseconds left. Throws when there are none. */
  left() {
    const left = Math.floor(this.ends - performance.now());
    if (this.over || left <= 0) throw this.late();
    return left;
  }

  /** The limit its transaction opens with, for every statement in it. */
  open() {
    return (this.allowed = this.left());
  }

  /** Before a statement that may wait: it ends with the request's time. */
  async bound(manager: EntityManager) {
    const left = this.left();
    if (this.allowed - left <= SLACK_MS) return;
    this.allowed = left;
    await manager.query(`SET LOCAL statement_timeout = '${left}ms'`);
  }

  /** The last thing before the commit: past the time, nothing is kept. */
  commit() {
    this.left();
    this.committing = true;
  }

  /** The work's outcome, or `late` as soon as the time is over. */
  async answer<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const over = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (this.committing) return;
        this.over = true;
        reject(this.late());
      }, this.ends - performance.now());
    });
    try {
      return await Promise.race([work, over]);
    } finally {
      clearTimeout(timer);
    }
  }
}
