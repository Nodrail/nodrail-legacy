// What the control plane counted and has ended, given back to it.
import { countedByServer, limitCount } from "./coordination-rules.ts";
import type { HookResult } from "./actions.ts";
import type { HostEvent } from "./hook-host-event.ts";
import { deniesCall } from "./hook-touches.ts";
import { dispatchEnd } from "./host-dispatch.ts";
import { parseEvent } from "./local-hook.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import { sharedCallLimits, sharedCalls } from "./shared-calls.ts";

/** How long giving back a denied call's place may take. */
const GIVE_BACK_TIMEOUT_MS = 1_000;

/**
 * Tells the control plane a dispatch or call it counted has ended, so its
 * place is free now: at its outcome, or, denied here after the control
 * plane admitted it, as a call that failed. Only a policy that counts
 * dispatches or calls has any; never blocks the call. A denied call's
 * place is given back only if it may have one (`held`).
 */
export async function endDispatch(
  stdin: string,
  input: {
    document: PolicyDocument;
    access: (
      stdin: string,
      options?: { timeoutMs: number },
    ) => Promise<unknown>;
    host: string;
    now: Date;
    denied?: { held: boolean };
  },
) {
  const dispatches = runLimitsOf(input.document).some(
    (limit) => limitCount(limit) === "dispatches" && countedByServer(limit),
  );
  if (!dispatches && !sharedCallLimits(input.document).length) return;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (!event) return;
  const ended =
    input.denied && event.hook_event_name === "PreToolUse"
      ? { ...event, hook_event_name: "PostToolUseFailure" }
      : event;
  const over =
    (dispatches && dispatchEnd(ended)) ||
    (input.denied?.held !== false &&
      sharedCalls(ended, input).sent.ended === "call");
  if (!over) return;
  try {
    await input.access(
      JSON.stringify(ended),
      // A denied call waits for this: only as long as it is worth.
      input.denied ? { timeoutMs: GIVE_BACK_TIMEOUT_MS } : undefined,
    );
  } catch {
    // Not given back now, its place ends with its turn or its lease.
  }
}

type Counting = {
  document: PolicyDocument;
  host: string;
  now: Date;
  access: (stdin: string, options?: { timeoutMs: number }) => Promise<unknown>;
};

/**
 * What a call may hold at the control plane until it is decided. Denied
 * after it was counted, it won't run, so its place is given back; watched,
 * it runs uncounted, as on a machine: what audit mode counts is what
 * enforcement would.
 */
export function countedPlaces(
  { stdin, copilot }: Pick<HostEvent, "stdin" | "copilot">,
  { connected, ...counting }: Counting & { connected: boolean },
) {
  let held: string | undefined;
  let denied = false;
  const giveBack = () =>
    endDispatch(held ?? stdin, {
      ...counting,
      denied: { held: held !== undefined },
    });
  return {
    /** The control plane may hold a place for this call's event. */
    held(event: string) {
      held = event;
    },
    /** The policy denied it, even when a watched call then goes ahead. */
    denied() {
      denied = true;
    },
    /** The decision, its call's place given back if it is denied or fails. */
    async keptUnless(decide: () => Promise<HookResult>) {
      let decided: HookResult;
      try {
        decided = await decide();
      } catch (error) {
        // Blocked, as it couldn't be decided.
        if (held) await giveBack();
        throw error;
      }
      const may = held !== undefined || (connected && !copilot);
      if (may && (denied || deniesCall(decided))) await giveBack();
      return decided;
    },
  };
}
export type CountedPlaces = ReturnType<typeof countedPlaces>;
