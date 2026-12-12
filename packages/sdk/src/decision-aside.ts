// What the control plane fails on though it works, set aside by the decision
// queue's sender: one bad item must not hold back everything behind it.
import type { Queued } from "./decision-report.ts";
import { Failed, works, type Api } from "./decision-request.ts";
import type { Counts } from "./telemetry.ts";
import { TRIED_MS } from "./unanswered-report.ts";

/** An entry set aside, and when the control plane first failed on it. */
export type Aside = Queued & { since?: number };

/** What the sender knows of them, and whom it asks. */
type Setting = Api & { counts: Counts; aside: Aside[] };

/**
 * Sets entries aside that the control plane failed on though it works, so
 * the rest go on without them. After a day they are dropped, and counted.
 */
export function setAside(
  sender: Setting,
  entries: Aside[],
  { status }: Failed,
) {
  const { counts, aside } = sender;
  const code = `HTTP_${status}`;
  const now = Date.now();
  for (const entry of entries) {
    const { since = now } = entry;
    if (now - since < TRIED_MS) {
      aside.push({ ...entry, since });
      counts.retrying = { at: new Date(now).toISOString(), error: code };
    } else {
      counts.rejected += 1;
      counts.lastRejection = code;
    }
  }
}

/**
 * Sends, up to `tries` times while the control plane fails on it though it
 * works: a moment's failure must not cost an entry its place. Answers with
 * the last such failure; any other is thrown, and the queue keeps its order.
 */
export async function attempt<T>(
  api: Api,
  digest: unknown,
  send: () => Promise<T>,
  tries = 2,
): Promise<T | Failed> {
  for (let left = tries; ; left -= 1)
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof Failed && (await works(api, digest)))) throw error;
      if (left <= 1) return error;
    }
}

/** Whether a decision this outcome answers was set aside: it waits with it. */
export const waits = ({ aside }: Setting, key: string) =>
  aside.some((entry) => {
    const decided = entry.type === "decision" && entry.item.idempotency_key;
    return (
      typeof decided === "string" &&
      (decided === key || decided.startsWith(`${key}#`))
    );
  });
