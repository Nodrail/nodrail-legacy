import { deny, type HookResult } from "./actions.ts";
import type { SharedBudgetClaim } from "./budget-claims.ts";
import { copilotAnswer, copilotRefusal } from "./copilot-hook.ts";
import type { DecisionSink } from "./decision-report.ts";
import { hookBudgetAuthority } from "./hook-budgets.ts";
import type { LocalHookOptions } from "./local-hook.ts";
import type { Environment } from "./run-key.ts";
import type { Reach } from "./hook-unreachable.ts";
import { unansweredCalls } from "./unanswered-calls.ts";

export function budgetExecution(
  sink: DecisionSink | null,
  config: {
    env: Environment;
    policyDigest: string | null;
    fetch?: typeof fetch;
    /** With entries marked `unreachable: allow`: what goes ahead unanswered. */
    reach?: Reach | null;
  },
) {
  const claims: SharedBudgetClaim[] = [];
  let parts = 0;
  const held = unansweredCalls(() => parts === 1 && !claims.length);
  return {
    /** What goes ahead unanswered, until the whole call is answered. */
    held,
    /** Another part of the host's call: all are counted before one is judged. */
    part: () => void (parts += 1),
    async prepare(event: string, options: LocalHookOptions) {
      let unanswered: string[] | undefined;
      const budgets =
        sink &&
        (await hookBudgetAuthority(
          event,
          options,
          {
            ...config,
            destination: sink.destination,
            onClaim: (claim) => claims.push(claim),
            onUnanswered: (ids) => {
              unanswered = ids;
            },
          },
          config.fetch,
        ));
      return {
        ...options,
        budgets: budgets || undefined,
        ...(unanswered
          ? { unanswered: [...(options.unanswered ?? []), ...unanswered] }
          : {}),
      };
    },
    /**
     * The host's whole call is decided: one that goes ahead records what
     * went unanswered, and its shared budgets' claims wait for its outcome.
     */
    finish(result: HookResult, copilot: boolean) {
      const reject = (reason: string) =>
        (copilot ? copilotRefusal : deny)(`Nodrail: ${reason}`);
      const cancel = () => {
        if (claims.length) sink?.cancel(claims);
      };
      if (refuses(result, copilot)) {
        cancel();
        return result;
      }

      let forget = () => {};
      if (claims.length)
        try {
          if (!sink) throw new Error("No outcome sink");
          forget = sink.remember(claims);
        } catch {
          cancel();
          return reject("the shared budget claims could not be recorded.");
        }
      let why = "the shared budget lease expired before execution.";
      try {
        const standing = held.settle(() =>
          claims.every(
            ({ expiresAt, expiresTick }) =>
              Date.now() < expiresAt && performance.now() < expiresTick,
          ),
        );
        if (standing) return result;
      } catch (error) {
        why = `${String(error)} So this action is blocked.`;
      }
      cancel();
      forget();
      return reject(why);
    },
  };
}

/** Whether the host's whole call is refused, in Copilot's answer or Claude Code's. */
export const refuses = (result: HookResult, copilot: boolean) =>
  result.exitCode !== 0 ||
  Boolean(copilot ? result.stdout : copilotAnswer([result]).stdout);
