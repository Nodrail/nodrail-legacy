import type { Command } from "../context.ts";
import { isUuid } from "../api.ts";
import { EFFECTIVE_FILE } from "./claude-code.ts";
import { credentialChecks } from "./connect.ts";
import { livePolicy } from "./connect-policy.ts";
import { secretChecks } from "./connections.ts";
import { askedPins } from "./plan-pinned.ts";
import { planSetup, type SetupInput, type SetupPlan } from "./plan.ts";
import { verifierChecks } from "./verifiers.ts";
import { appliedWorkspaceId, needsVerifier } from "./workspace-id.ts";

/** The workspace's id, when a file would hold it and doesn't yet. */
function newWorkspaceId(
  { root }: SetupInput,
  plan: SetupPlan,
  workspaceId: string | undefined,
) {
  const effective = plan.files.find(({ path }) => path === EFFECTIVE_FILE);
  return workspaceId &&
    isUuid(workspaceId) &&
    plan.connect &&
    effective &&
    needsVerifier(effective.content.toString("utf8")) &&
    appliedWorkspaceId(root, plan.connect) !== workspaceId
    ? workspaceId
    : undefined;
}

/**
 * The plan and what it was made from, with what the control plane gave for
 * the connection's file: planned again, once, only when there is any.
 */
function withAnswers<Input extends SetupInput>(
  planned: { input: Input; plan: SetupPlan },
  { workspaceId, pins }: Pick<SetupInput, "workspaceId" | "pins">,
): { input: Input; plan: SetupPlan } {
  if (!workspaceId && !pins) return planned;
  const input = {
    ...planned.input,
    ...(workspaceId ? { workspaceId } : {}),
    ...(pins ? { pins } : {}),
  };
  return { input, plan: planSetup(input) };
}

/**
 * What only the control plane and the environment can say of a plan: its
 * checks and changes are added to the plan returned, which is the one to
 * show and apply, from the input returned beside it.
 */
export async function checkSetup<Input extends SetupInput>(
  command: Command,
  planned: { input: Input; plan: SetupPlan },
) {
  const { io } = command;
  const { root, proposed } = planned.input;
  const policy = await livePolicy(planned.plan, io, root, {
    replaceLive: command.values["replace-live"] ?? false,
    proposedLock: proposed?.lock,
  });
  const signing = await askedPins(command, planned.plan, root);
  const { input, plan } = withAnswers(planned, {
    workspaceId: newWorkspaceId(
      planned.input,
      planned.plan,
      policy.workspaceId,
    ),
    pins: signing?.pins,
  });
  if (signing) plan.checks.push(signing.check);
  plan.checks.push(...secretChecks(plan, io.env));
  plan.checks.push(...policy.checks);
  plan.remoteChanges = policy.changes;
  plan.checks.push(...(await credentialChecks(plan, io.env, io.fetch)));
  if (plan.connect?.decide !== "cloud")
    plan.checks.push(
      ...(await verifierChecks(
        { ...command, api: () => command.api(root) },
        plan,
      )),
    );
  return { policy, input, plan };
}
