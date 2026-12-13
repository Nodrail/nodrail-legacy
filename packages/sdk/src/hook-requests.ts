// The time a connected hook's requests share. Each has its own limit, but
// after a call waited for a slot (shared-wait.ts) their sum could pass the
// hook's deadline, which would end it with a place taken and no answer.
import { hookTimeLeft } from "./hook-guard.ts";

/** What is kept of the hook's time after its last request: giving a place back (1 s), and answering. */
const KEPT_MS = 1_500;

/**
 * A fetch that is given up when the hook's time is nearly over. That isn't
 * the control plane failing to answer, so it is no time-out: nothing goes
 * ahead for it (`unreachable: allow`), and the call is blocked.
 */
export const withinHook =
  (send: typeof fetch): typeof fetch =>
  async (url, init) => {
    const left = hookTimeLeft() - KEPT_MS;
    if (!Number.isFinite(left)) return send(url, init);
    const over = new AbortController();
    const timer = setTimeout(
      () => over.abort(new Error("the hook ran out of time")),
      Math.max(0, left),
    );
    timer.unref();
    return send(url, {
      ...init,
      signal: AbortSignal.any([
        over.signal,
        ...(init?.signal ? [init.signal] : []),
      ]),
    });
  };
