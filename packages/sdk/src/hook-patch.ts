// What is reported of a Copilot patch, which is one call to the host and is
// judged file by file: each file's decision, once the whole is answered.
import type { HookResult } from "./actions.ts";
import { refuses } from "./hook-budget-execution.ts";
import { told, type Observed } from "./hook-telemetry.ts";
import type { LocalHookOptions } from "./local-hook.ts";

/** Reports each file's decision: a refused patch changes none of them. */
export function reportPatch(
  result: HookResult,
  notices: Observed[],
  observe: LocalHookOptions["observe"],
) {
  for (const item of notices)
    observe?.(
      refuses(result, true) && told(item.judged) === "allow"
        ? deniedPatch(item, result)
        : item,
    );
  return result;
}

function deniedPatch(item: Observed, result: HookResult): Observed {
  const { decision } = item.judged;
  return {
    ...item,
    judged: {
      ...item.judged,
      result,
      decision: decision && {
        ...decision,
        outcome: "deny",
        matchedRuleId: null,
        explanation: "Another change in the same Copilot patch was denied.",
      },
    },
  };
}
