// Whether the host enforces the locked policy here: what `plan
// --require-active` and `job run` refuse to go on without.
import type { Command } from "../context.ts";
import { activation, policyRevisionPending } from "./activation.ts";
import type { ProposedProject } from "../project/project.ts";
import { planPinned } from "./plan-pinned.ts";
import { isReady, type SetupInput, type SetupPlan } from "./plan.ts";
import { checkSetup } from "./preflight.ts";
import { enforced, type Activation } from "./status.ts";

export const modeOf = (plan: SetupPlan) => plan.connect?.enforce ?? "on";
export const WATCH_DETAIL =
  "watch mode lets tool calls continue; set enforce: on, lock and apply again";

/**
 * Why the locked policy isn't what the host enforces here, as `plan
 * --require-active` refuses it, or null when it is: watch mode, a pending
 * revision, or a hook the host doesn't run.
 */
export function notEnforced(
  result: SetupPlan,
  active: Activation,
  revisionPending: boolean,
) {
  if (modeOf(result) === "watch")
    return `The policy isn't enforced here yet: ${WATCH_DETAIL}.`;
  if (enforced(active) && revisionPending)
    return "The locked policy revision is pending. Run nodrail apply.";
  if (!enforced(active))
    return `The policy isn't enforced here yet (${active.state}): ${active.detail}.`;
  return null;
}

/**
 * The plan and how the host stands, read the way `plan` reads them: the
 * setup apply would make, the control plane's view of it, the hook's
 * activation, and whether a policy revision is pending.
 */
export async function enforcement(
  command: Command,
  input: SetupInput,
  proposed?: ProposedProject,
) {
  const { reviewed: result } = await planPinned(command, input);
  const live = await checkSetup(command, input.root, result, proposed);
  const active = await activation(result, input.root, command.io);
  const revisionPending =
    policyRevisionPending(result) || live.changes?.publishes_policy === true;
  return { result, live, active, revisionPending };
}

/**
 * Why `host` doesn't enforce the locked policy in `root`, by the same
 * reading `plan --require-active` makes, or null when it does. A job also
 * needs the setup as this nodrail applies it, every file kept: then the
 * hook the host runs is this nodrail's (installed, the very same build),
 * which knows a job's session and the lifecycle events. An older hook
 * fails closed instead: it can't read a run with them, and without the
 * job's allow its host refuses every call that isn't pre-approved.
 */
export async function hostNotEnforced(
  command: Command,
  root: string,
  runtime: string,
) {
  const { io } = command;
  const { result, active, revisionPending } = await enforcement(command, {
    root,
    home: io.home,
    env: io.env,
    runtime,
  });
  if (!isReady(result))
    return "The setup here isn't what apply would make: run nodrail plan and see what is marked !.";
  const inactive = notEnforced(result, active, revisionPending);
  if (inactive) return inactive;
  const changed = result.steps
    .filter((step) => step.action !== "keep")
    .map((step) => step.path);
  if (!changed.length) return null;
  const named = changed.slice(0, 3).join(", ");
  const more = changed.length > 3 ? ` and ${changed.length - 3} more` : "";
  return `apply would still change ${named}${more}, so the hook may not be this nodrail's. Run nodrail apply.`;
}
