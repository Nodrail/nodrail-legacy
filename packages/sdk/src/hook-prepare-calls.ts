// Each call's preparation: its access check, its run limits and telemetry
// budgets, then its decision (hook-decide-call.ts).
import type { accessChecks } from "./hook-access.ts";
import {
  telemetryDenial,
  type StandingTarget,
} from "./hook-budget-standing.ts";
import type { budgetExecution } from "./hook-budget-execution.ts";
import type { HookRun } from "./hook-command.ts";
import { decideCall } from "./hook-decide-call.ts";
import type { PrepareTool } from "./hook-host-event.ts";
import type { HookPolicy } from "./hook-policy.ts";
import {
  rollbackDeniedDispatch,
  runLimitGate,
  runLimitPlace,
} from "./hook-run-limit.ts";
import type { TouchTarget } from "./hook-touches.ts";
import type { Reach } from "./hook-unreachable.ts";
import type { HostDenial } from "./host-denial.ts";
import type { CountedPlaces } from "./end-counted.ts";
import { withRunLimits } from "./limit-on-access.ts";
import { parseEvent, type LocalHookOptions } from "./local-hook.ts";
import type { Environment } from "./run-key.ts";
import { nonEmptyText } from "./text.ts";

/**
 * The call's refusal before the rules, in order: a stopped run, a full run
 * limit or a paused agent (the access check); a run limit with no control
 * plane to count runs; then a used-up telemetry budget. None of them is
 * one a rule can lift. Watched, a run limit refuses nothing: the call goes
 * ahead past it, and telemetry budgets aren't asked.
 */
async function callerOf(
  event: string,
  access: Awaited<ReturnType<ReturnType<typeof accessChecks>>>,
  context: {
    limited: Parameters<typeof runLimitGate>[1];
    run: HookRun;
    standing: StandingTarget | null | undefined;
    env: Environment;
    reach: Reach | null;
  },
) {
  if (access.accessRefusal) return access;
  const checked = withRunLimits(
    access,
    runLimitGate(event, context.limited),
    context.limited.watch,
  );
  if (checked.accessRefusal) return checked;
  let unanswered: string[] | undefined;
  const budget =
    context.standing === undefined
      ? null
      : await telemetryDenial(event, context.run, {
          target: context.standing,
          env: context.env,
          reach: context.reach,
          onUnanswered: (ids) => {
            unanswered = ids;
          },
        });
  if (unanswered)
    return {
      ...checked,
      unanswered: [...(checked.unanswered ?? []), ...unanswered],
    };
  if (!budget) return checked;
  return {
    ...checked,
    accessRefusal: budget.reason,
    ...(budget.budget
      ? {
          accessDenial: {
            kind: "telemetry_budget",
            id: budget.budget,
          } as HostDenial,
        }
      : {}),
  };
}

export function prepareCalls(input: {
  run: HookRun;
  base: LocalHookOptions;
  env: Environment;
  connected: HookPolicy | null;
  watch: boolean;
  access: ReturnType<typeof accessChecks>;
  execution: ReturnType<typeof budgetExecution>;
  runs: boolean;
  target: TouchTarget;
  /** Where telemetry budgets are asked about; undefined when watched. */
  standing: StandingTarget | null | undefined;
  reach: Reach | null;
  places: CountedPlaces;
}): PrepareTool {
  const { run, base, env, access, places } = input;
  const limited = runLimitPlace(
    run,
    base,
    { connected: !!input.target, watch: input.watch },
    env,
  );
  return async (event, alone) => {
    input.execution.part();
    // Dispatch leases are taken before the rules: until the call is
    // decided, an exception gives them back, so none leaks a slot.
    let claims: string[] | undefined;
    let decided = false;
    const giveBack = () => {
      if (decided || !claims?.length) return;
      const parsed = parseEvent(event) ?? {};
      rollbackDeniedDispatch(
        { cwd: nonEmptyText(parsed.cwd) ?? process.cwd(), env },
        claims,
      );
    };
    try {
      const { mayHold, ...checked } = await access(event, {
        // A part that waits could hold back one that has its place already.
        waits: alone,
      });
      if (mayHold) places.held(event);
      const { accessWarning, ...caller } = await callerOf(event, checked, {
        limited,
        run,
        standing: input.standing,
        env,
        reach: input.reach,
      });
      claims = (caller as { dispatchClaims?: string[] }).dispatchClaims;
      return await decideCall(event, input, {
        caller,
        accessWarning,
        done: () => {
          decided = true;
        },
        giveBack,
        denied: places.denied,
      });
    } catch (error) {
      giveBack();
      throw error;
    }
  };
}
