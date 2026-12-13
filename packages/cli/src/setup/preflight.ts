import type { Command } from "../context.ts";
import { isUuid } from "../api.ts";
import { EFFECTIVE_FILE } from "./claude-code.ts";
import { credentialChecks } from "./connect.ts";
import { livePolicy } from "./connect-policy.ts";
import { secretChecks } from "./connections.ts";
import { planSetup, type SetupInput, type SetupPlan } from "./plan.ts";
import { verifierChecks } from "./verifiers.ts";
import { appliedWorkspaceId, needsVerifier } from "./workspace-id.ts";

/**
 * The plan and what it was made from, with the workspace's id the control
 * plane gave: planned again only when a file would hold it and doesn't yet.
 */
function withWorkspaceId<Input extends SetupInput>(
  input: Input,
  plan: SetupPlan,
  workspaceId: string | undefined,
): { input: Input; plan: SetupPlan } {
  const effective = plan.files.find(({ path }) => path === EFFECTIVE_FILE);
  if (
    !workspaceId ||
    !isUuid(workspaceId) ||
    !plan.connect ||
    !effective ||
    !needsVerifier(effective.content.toString("utf8")) ||
    appliedWorkspaceId(input.root, plan.connect) === workspaceId
  )
    return { input, plan };
  const known = { ...input, workspaceId };
  return { input: known, plan: planSetup(known) };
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
  const { input, plan } = withWorkspaceId(
    planned.input,
    planned.plan,
    policy.workspaceId,
  );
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
