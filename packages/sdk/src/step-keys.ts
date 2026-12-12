// Which value of each key a step counts for, read from the order of its
// run's ledger: the value set when the step started. With none set yet, or
// when the brief of its dispatch named another value, it counts for no
// value of that key. Pure, and nothing is written for it, so a ledger of an
// older hook reads the same way.
import type { KeyValues } from "./keys.ts";
import type { RunEvent } from "./runs.ts";

/**
 * How long a dispatch that named another value may still be the one a step
 * starts for, once later ones went ahead: a dispatch refused at the host's
 * prompt never starts, and nothing says so.
 */
const STARTS_WITHIN_MS = 3_600_000;

/** A dispatch no step started for yet, and the keys its brief, or one it can't be told from, named another value of, with when. */
type Dispatch = { key?: string; at: number; others: Map<string, number> };

/** A step's first id: a Codex child's later turns are `<id>#<n>`. */
const childOf = (step: string) => step.replace(/#\d+$/, "");

/**
 * Reads a run's events in order. A start doesn't say which dispatch it is
 * of, so while one that named another value may still start, no step that
 * starts counts for that key: never a guess in the step's favour.
 */
export class KeyReader {
  private readonly set: KeyValues = {};
  /** What each step counts for, by its latest start. */
  private readonly steps = new Map<string, KeyValues>();
  /** The keys each child's dispatch named another value of, or may have. */
  private readonly children = new Map<string, Set<string>>();
  private named = new Set<string>();
  private waiting: Dispatch[] = [];

  /** Takes the next event; for one that counts, the keys it counts for. */
  next(event: RunEvent): KeyValues {
    if (event.type === "run.key") this.key(event);
    else if (event.type === "action") return this.action(event);
    else if (event.type === "action.result" && event.execution === "failed")
      this.waiting = this.waiting.filter(({ key }) => key !== event.key);
    else if (event.type === "step.started") this.start(event);
    else if (event.type === "step.finished") return this.of(event.step);
    return {};
  }

  /** What the step counts for so far: nothing when its start wasn't seen. */
  of = (step: string): KeyValues => this.steps.get(step) ?? {};

  private key(event: Extract<RunEvent, { type: "run.key" }>) {
    const value = this.set[event.name];
    if (value === undefined && !event.ignored)
      this.set[event.name] = event.value;
    else if (value !== event.value && event.source.startsWith("brief:"))
      this.named.add(event.name);
  }

  private action(event: Extract<RunEvent, { type: "action" }>): KeyValues {
    // What a dispatch's brief gives is recorded just before its action.
    const named = this.named;
    this.named = new Set();
    if (event.operation === "agent" && event.outcome !== "deny") {
      const at = Date.parse(event.at);
      this.waiting.push({
        ...(event.key ? { key: event.key } : {}),
        at,
        others: new Map([...named].map((name) => [name, at])),
      });
    }
    return event.step ? this.of(event.step) : { ...this.set };
  }

  private start(event: Extract<RunEvent, { type: "step.started" }>) {
    const child = childOf(event.step);
    // A child resumed, or given more work, has no dispatch of its own.
    const others =
      this.children.get(child) ?? this.dispatched(Date.parse(event.at));
    this.children.set(child, others);
    this.steps.set(
      event.step,
      Object.fromEntries(
        Object.entries(this.set).filter(([name]) => !others.has(name)),
      ),
    );
  }

  /** One dispatch started: the keys it may have named another value of. */
  private dispatched(now: number): Set<string> {
    const last = this.waiting.at(-1);
    const recent = (at: number) => now - at <= STARTS_WITHIN_MS;
    this.waiting = this.waiting.filter(
      (each) => each === last || recent(each.at),
    );
    const others = new Map<string, number>();
    for (const each of this.waiting)
      for (const [name, at] of each.others)
        if (recent(at) || (each === last && at === each.at))
          others.set(name, Math.max(at, others.get(name) ?? at));
    this.waiting = this.waiting
      .slice(1)
      .map((each) => ({ ...each, others: new Map(others) }));
    return new Set(others.keys());
  }
}

/** What a step counts for, with its run's events so far. */
export function stepKeys(events: readonly RunEvent[], step: string) {
  const reader = new KeyReader();
  for (const event of events) reader.next(event);
  return reader.of(step);
}
