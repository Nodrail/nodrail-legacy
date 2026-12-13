import "server-only";
import { descriptorDigest, type ActionDescriptor } from "@nodrail/sdk/protocol";
import {
  MAIN_AGENT,
  type PolicyDocument,
  type Descriptor,
  type SimulationResult,
} from "@nodrail/sdk";
import { AppError, type RuntimeContext } from "@/server/db/context";
import {
  decideInRun,
  versionPolicy,
  type Place,
} from "@/server/modules/runs/history";

/** The environment's live version, as the engine reads it. */
export async function activePolicy(context: RuntimeContext) {
  const { manager, workspaceId, environmentId } = context;
  const [active]: { policy_version_id: string }[] = await manager.query(
    `SELECT policy_version_id FROM nodrail.active_policies
     WHERE workspace_id = $1 AND environment_id = $2`,
    [workspaceId, environmentId],
  );
  if (!active) throw new AppError("BUSY");
  return {
    policyVersionId: active.policy_version_id,
    ...(await versionPolicy(context, active.policy_version_id)),
  };
}

/**
 * A version as a call that is only counted is judged by: its stops, loop
 * guards and the budgets of its run. Its gates are about the work of the run
 * it runs in, and a day's budget across the environment counts it there.
 */
export function countedPolicy(
  policy: ActivePolicy,
  countOnly: boolean | undefined,
): ActivePolicy {
  const { document } = policy;
  if (!countOnly || document.version === 1) return policy;
  const counted = { ...document, gates: [] };
  return {
    ...policy,
    document:
      "limits" in counted
        ? ({
            ...counted,
            limits: counted.limits.filter(
              ({ per, across }) => !(per === "day" && across === "environment"),
            ),
          } as PolicyDocument)
        : counted,
  };
}

const descriptorFor = (
  context: RuntimeContext,
  descriptor: ActionDescriptor,
): Descriptor => ({
  agentId: context.agentId,
  installationId: context.installationId,
  toolKey: descriptor.tool,
  operationKey: descriptor.operation,
  resourceKind: descriptor.resource.kind,
  resourceId: descriptor.resource.id,
  params: descriptor.params,
});

export type ActivePolicy = Awaited<ReturnType<typeof activePolicy>>;

/**
 * Whether this version's decisions read run history, so runs are locked:
 * every version with gates and budgets (document version 2 and up).
 */
export const readsRuns = ({ document }: ActivePolicy) => document.version !== 1;

/** Who makes a call, as the run records it: an enrolled caller, or a step. */
export type CallerOfCall = { agent: string; enrolled: boolean };

/**
 * The call as its run's history records it, which loop guards compare: its
 * descriptor's digest (tool, operation, resource and parameters), under the
 * agent its action is recorded by (an enrolled caller's own name, else the
 * step's agent, `main` outside steps).
 */
function guardCall(
  context: RuntimeContext,
  descriptor: ActionDescriptor,
  place: Place | null,
  caller: CallerOfCall | undefined,
) {
  if (!place || !caller) return null;
  return {
    input: descriptorDigest(context.installationId, descriptor),
    agent: caller.enrolled ? caller.agent : (place.step?.agent ?? MAIN_AGENT),
  };
}

/**
 * The active version decides, with the run's history when it has one, and
 * Cloud's count of each numeric budget covering the call. `lock` (the
 * permit): those budgets' windows are locked first, after the action and
 * its run, so the count stays true until the permit's transaction ends.
 * With `caller`, loop guards compare the call with the run's history too.
 */
export async function judge(
  context: RuntimeContext,
  { policyVersionId, document, guardKeys }: ActivePolicy,
  descriptor: ActionDescriptor,
  {
    place,
    beforeActionId,
    lock = false,
    caller,
  }: {
    place: Place | null;
    beforeActionId?: string;
    lock?: boolean;
    caller?: CallerOfCall;
  },
) {
  const verdict = await decideInRun(context, {
    document,
    descriptor: descriptorFor(context, descriptor),
    place,
    beforeActionId,
    lockBudgets: lock,
    call: guardCall(context, descriptor, place, caller),
    guardKeys,
  });
  return { policyVersionId, verdict };
}

/** Only an allow goes ahead; a deny, and a call no rule covers, are denied. */
export type InitialEvaluation = "ready" | "denied";

export const initialFor: Record<
  SimulationResult["outcome"],
  InitialEvaluation
> = {
  allow: "ready",
  none: "denied",
  deny: "denied",
};
