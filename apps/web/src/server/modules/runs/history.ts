import "server-only";
import {
  explainGuard,
  guardsOf,
  isAccountable,
  isTelemetryBudget,
  simulate,
  type AccountableDocument,
  type GuardCall,
  type Descriptor,
  type KeyDeclarations,
  type LoopGuard,
  type NumericBudget,
  type PolicyBudget,
  type PolicyDocument,
  type PolicyGate,
  type RunContext,
  type SimulationResult,
} from "@nodrail/sdk";
import type {
  BriefContract,
  CompiledCondition,
  InputContract,
  ReceiptContract,
} from "@nodrail/sdk/contracts";
import { readsQueries, type HistoryReader } from "@nodrail/sdk/yaml";
import type { EntityManager } from "typeorm";
import { standingDto } from "@/contracts/v1/budgets";
import {
  admit,
  withLimits,
  type Admission,
} from "@/server/modules/budgets/reserve";
import {
  gapText,
  type RequirementStatusDto,
  type RunHoldDto,
} from "@/contracts/v1/runs";
import type { Condition, ResourceScope } from "@/contracts/v1/policies";
import { PolicyRule, PolicyVersion } from "@/server/db/entities";
import { gateHistory, keyEvents } from "@/server/modules/steps/gate-query";
import { cloudDocument, contractValues, decideHandback } from "./contracts";
import { gapOf } from "./gaps";
import { gateRequirements } from "./requirements";
import { runEvents } from "./run-events";

type Scope = { manager: EntityManager; workspaceId: string };

export {
  MAX_EVENTS,
  cloudCallKey,
  runEvents,
  type ReceiptRecord,
} from "./run-events";

/**
 * What a version stores besides its rules. Agents and installations by id.
 * `receipts`, from a rules file with declared contracts (document version
 * 3): each agent's receipt contract, pinned by its digest, as the engine
 * compiled it. Cloud reads a step's receipt with it and gates check it.
 */
export type RunPolicy = {
  gates: PolicyGate[];
  budgets: PolicyBudget[];
  receipts?: Record<string, ReceiptContract>;
  /** By agent, when the file declares briefs. */
  briefs?: Record<string, BriefContract>;
  /** By `<tool>.<operation>`, when the file declares operation inputs. */
  inputs?: Record<string, InputContract>;
  /** By name, when the file declares keys: what PR outcomes' branches are read with. */
  keys?: KeyDeclarations;
  /** Each rule's typed `where`, by logical rule id: a rule row has no place for it. */
  where?: Record<string, CompiledCondition[]>;
  /**
   * From a document version 5 (engine level 6): its loop guards, by logical
   * id. A version stores them exactly when it was version 5.
   */
  guards?: LoopGuard[];
  /**
   * Each loop guard's id as its file declared it (`no-repeats`), by logical
   * id: what a guard's denial and stop are named by, as the hook names them.
   */
  guardKeys?: Record<string, string>;
  /**
   * Each numeric or telemetry budget's id as its file declared it
   * (`run-spend`), by logical id: what a telemetry budget's denial names, as
   * the hook names it.
   */
  limitKeys?: Record<string, string>;
} & Partial<
  /**
   * From a document version 4 or 5 (engine level 5 or 6), kept whole:
   * numeric and telemetry budgets (`limits`, by logical id) and the evidence
   * contracts gates' `evidence` requirements read. A version stores them
   * exactly when it was version 4 or 5; with a telemetry budget, version 5.
   */
  Pick<AccountableDocument, "limits" | "evidence">
> &
  Partial<
    /**
     * From a document version 5 (engine level 6), kept whole by their own
     * ids: run limits and path locks. A version stores them exactly when it
     * was version 5, and then it has the version 4 fields too.
     */
    Pick<Extract<PolicyDocument, { version: 5 }>, "run_limits" | "path_locks">
  >;

/** A stored rule as the engine reads it. Agents and installations are ids. */
export const toPolicyRule = (rule: PolicyRule) => ({
  id: rule.logicalRuleId,
  name: rule.name,
  effect: rule.effect,
  agentKey: rule.agentId,
  installationName: rule.installationId,
  toolKey: rule.toolKey,
  operationKey: rule.operationKey,
  resource: rule.resourceScope as ResourceScope,
  conditions: rule.conditions as Condition[],
  expiresAt: rule.expiresAt?.toISOString() ?? null,
});

/**
 * The gates and budgets a version decides with. The one place a version's
 * document version is resolved: with `NODRAIL_RUN_POLICY_DISABLED=1` every
 * version decides as document version 1, rules alone, and runs are recorded
 * without locking. An operator's switch for an incident; see the README.
 */
export function liveRunPolicy(stored: unknown): RunPolicy | null {
  if (process.env.NODRAIL_RUN_POLICY_DISABLED === "1") return null;
  return (stored as RunPolicy | null) ?? null;
}

/**
 * A version's run policy as one engine document: version 4 with numeric
 * budgets or evidence, version 3 with declared receipts, else version 2. A
 * gate added later without contract fields (from a form) is read as the
 * engine compiles one: pinned to its agent's receipt contract, with no
 * conditions.
 */
function runDocument(
  base: { rules: PolicyDocument["rules"] },
  live: RunPolicy,
): PolicyDocument {
  const { receipts, gates, budgets, briefs, inputs, keys, where } = live;
  const { limits, evidence } = live;
  const coordinated = coordinatedOf(live);
  const accountable =
    coordinated !== null || limits !== undefined || evidence !== undefined;
  if (!receipts && !accountable) return { version: 2, ...base, gates, budgets };
  const pinned = receipts ?? {};
  const contracts = {
    rules: base.rules.map((rule) => {
      const conditions = where?.[rule.id];
      return conditions ? { ...rule, where: conditions } : rule;
    }),
    budgets,
    receipts: pinned,
    ...(briefs ? { briefs } : {}),
    ...(inputs ? { inputs } : {}),
    ...(keys ? { keys } : {}),
    gates: gates.map((gate) => ({
      ...gate,
      requires: gate.requires.map((need) => ({
        where: [],
        authority: "agent-reported" as const,
        subject: null,
        ...need,
        contract: pinned[need.agent]?.contract ?? null,
      })),
    })),
  };
  if (!accountable) return { version: 3, ...contracts };
  const accounted = {
    ...contracts,
    limits: limits ?? [],
    evidence: evidence ?? {},
  };
  // Telemetry budgets are version 5's, as loop guards, run limits and path
  // locks are; a version 4 document has none.
  const numeric = accounted.limits.filter(
    (limit): limit is NumericBudget => !isTelemetryBudget(limit),
  );
  if (!coordinated && numeric.length === accounted.limits.length)
    return { version: 4, ...accounted, limits: numeric };
  return {
    version: 5,
    ...accounted,
    guards: [],
    run_limits: [],
    path_locks: [],
    ...coordinated,
  };
}

/**
 * What a version 5 document adds, when the version stored any of it: loop
 * guards, run limits and path locks. Null for an earlier version.
 */
function coordinatedOf({ guards, run_limits, path_locks }: RunPolicy) {
  if (!guards && !run_limits && !path_locks) return null;
  return {
    guards: guards ?? [],
    run_limits: run_limits ?? [],
    path_locks: path_locks ?? [],
  };
}

/** A version as one engine document: version 1 without gates or budgets. */
export async function versionDocument(
  scope: Scope,
  policyVersionId: string,
): Promise<PolicyDocument> {
  return (await versionPolicy(scope, policyVersionId)).document;
}

/** A version's document, and its loop guards' declared ids by logical id. */
export async function versionPolicy(
  { manager, workspaceId }: Scope,
  policyVersionId: string,
): Promise<{ document: PolicyDocument; guardKeys: Record<string, string> }> {
  const rules = await manager.findBy(PolicyRule, {
    workspaceId,
    policyVersionId,
  });
  const { runPolicy } = await manager.findOneByOrFail(PolicyVersion, {
    workspaceId,
    id: policyVersionId,
  });
  const base = { rules: rules.map(toPolicyRule) };
  const live = liveRunPolicy(runPolicy);
  return {
    document: live ? runDocument(base, live) : { version: 1, ...base },
    guardKeys: live?.guardKeys ?? {},
  };
}

/**
 * The live version's run policy in an environment, or null without one.
 * Decisions read run history only with one, so only then is a run locked
 * while an event is recorded; see `enterRun`.
 */
export async function liveRunPolicyIn(
  { manager, workspaceId }: Scope,
  environmentId: string,
) {
  const [row]: { run_policy: unknown }[] = await manager.query(
    `SELECT pv.run_policy FROM nodrail.active_policies ap
     JOIN nodrail.policy_versions pv
       ON pv.workspace_id = ap.workspace_id AND pv.id = ap.policy_version_id
     WHERE ap.workspace_id = $1 AND ap.environment_id = $2`,
    [workspaceId, environmentId],
  );
  return liveRunPolicy(row?.run_policy);
}

/** Where an action sits: its run's key and the step taking it. */
export type Place = {
  runId: string;
  key: string;
  step: { id: string; agent: string } | null;
};

/**
 * The run an already recorded action belongs to, or null. Locked while the
 * decision reads its history, when decisions read history at all.
 */
export async function placeOf(
  { manager, workspaceId }: Scope,
  actionId: string,
  lock: boolean,
): Promise<Place | null> {
  const [row]: {
    run_id: string;
    key: string;
    step_key: string | null;
    agent: string | null;
  }[] = await manager.query(
    `SELECT r.id AS run_id, r.key, ar.step_key, s.agent
     FROM nodrail.action_requests ar
     JOIN nodrail.runs r ON r.workspace_id = ar.workspace_id AND r.id = ar.run_id
     LEFT JOIN nodrail.run_steps s
       ON s.workspace_id = ar.workspace_id AND s.run_id = ar.run_id
      AND s.step_key = ar.step_key
     WHERE ar.workspace_id = $1 AND ar.id = $2
       AND r.installation_id = ar.installation_id
     ${lock ? "FOR UPDATE OF r" : ""}`,
    [workspaceId, actionId],
  );
  if (!row) return null;
  return {
    runId: row.run_id,
    key: row.key,
    step:
      row.step_key && row.agent ? { id: row.step_key, agent: row.agent } : null,
  };
}

/**
 * The one decision, for submitting, permitting and re-checking after a
 * publish: the engine, the version's document as Cloud may read it (a
 * `where` on a value it never sees fails closed), the values the action
 * carries, and the run's own history. A hand-back is decided as the local
 * hook decides it. In an environment (`scope.environmentId`), also Cloud's
 * count of each numeric budget covering the call; `lockBudgets` (the
 * permit) locks their windows first, after the action and its run.
 */
export async function decideInRun(
  scope: DecideScope,
  input: DecideInput & { lockBudgets?: boolean },
): Promise<RunVerdict> {
  const verdict = await decideRules(scope, input);
  const { environmentId } = scope;
  if (environmentId === undefined) return verdict;
  const { toolKey: tool, operationKey: operation, params } = input.descriptor;
  const admission = await admit(
    { manager: scope.manager, workspaceId: scope.workspaceId, environmentId },
    {
      document: input.document,
      descriptor: { tool, operation, params },
      place: input.place,
      lock: input.lockBudgets ?? false,
    },
  );
  return { ...withLimits(verdict, admission.standings), admission };
}

/** Where it is decided, and the project whose steps its gates' queries count. */
type DecideScope = Scope & {
  environmentId?: string;
  enrollmentProjectId?: string | null;
};

type DecideInput = {
  document: PolicyDocument;
  descriptor: Descriptor;
  place: Place | null;
  beforeActionId?: string;
  /**
   * The call as the run records it, for loop guards (version 5): its
   * descriptor's digest and the agent it is recorded under.
   */
  call?: Pick<GuardCall, "input" | "agent"> | null;
  /** Each loop guard's declared id, by logical id, to name it by. */
  guardKeys?: Record<string, string>;
};

/**
 * A loop guard's denial, in the words the hook would use: named by the id
 * its file declared, not its logical id.
 */
function namedGuard(result: SimulationResult, keys: Record<string, string>) {
  if (result.reason !== "guard") return result;
  const guard = result.guards?.find(({ id }) => id === result.matchedRuleId);
  if (!guard) return result;
  const named = { ...guard, id: keys[guard.id] ?? guard.id };
  return { ...result, explanation: explainGuard(named) };
}

async function decideRules(
  scope: DecideScope,
  input: DecideInput,
): Promise<RunVerdict> {
  const { descriptor, place } = input;
  const document = cloudDocument(input.document);
  const results = guardsOf(document).some(({ kind }) => kind === "failures");
  // Rules alone never read history, so a version 1 document skips it.
  const run: RunContext | null =
    place && document.version !== 1
      ? {
          run: place.key,
          step: place.step,
          events: [
            ...(readsQueries(document)
              ? await keyEvents(scope, place.runId)
              : []),
            ...(await runEvents(scope, place.runId, input.beforeActionId, {
              results,
            })),
          ],
        }
      : null;
  // Numeric budgets are counted by Cloud's own ledger (budgets/reserve.ts),
  // never by the engine here: it has no ledger, so it would hold them all.
  const decided = isAccountable(document)
    ? { ...document, limits: [] }
    : document;
  const now = new Date();
  const decide = (history: HistoryReader | null) =>
    simulate({
      document: decided,
      descriptor,
      now,
      run,
      history,
      values: contractValues(document, descriptor),
      call: input.call ?? null,
    });
  const { environmentId } = scope;
  const history =
    environmentId === undefined
      ? null
      : await gateHistory(
          {
            manager: scope.manager,
            workspaceId: scope.workspaceId,
            environmentId,
            projectId: scope.enrollmentProjectId ?? null,
          },
          decided,
          decide,
        );
  const result = decideHandback(
    namedGuard(decide(history), input.guardKeys ?? {}),
    { document, descriptor, run },
  );
  return {
    ...result,
    ...(place ? await explainGap(scope, place.runId, result, run) : {}),
    requirements: gateRequirements(document, result, run),
  };
}

/**
 * A gate's explanation, with the refused report it waits behind: an agent
 * it needs hasn't begun a step since.
 */
async function explainGap(
  scope: Scope,
  runId: string,
  result: SimulationResult,
  run: RunContext | null,
) {
  if (result.reason !== "gate") return {};
  const gate = result.gates.find(({ id }) => id === result.matchedRuleId);
  const waits = gate?.missing.some(
    ({ agent }) =>
      !run?.events.some(
        (event) => event.type === "step.started" && event.agent === agent,
      ),
  );
  const gap = waits ? await gapOf(scope, runId) : null;
  return gap ? { explanation: `${result.explanation} ${gapText(gap)}` } : {};
}

/** The engine's decision, and how each requirement of a holding gate stood. */
export type RunVerdict = SimulationResult & {
  requirements?: RequirementStatusDto[];
  /** The numeric budgets counted, and the windows a permit locked. */
  admission?: Admission;
};

/** What a gate or budget held back, kept with the action and shown to people. */
export function holdOf(result: RunVerdict): RunHoldDto | null {
  if (result.reason === "gate") {
    const gate = result.gates.find(({ id }) => id === result.matchedRuleId);
    if (!gate) return null;
    const { id, name, missing } = gate;
    const { explanation, requirements } = result;
    return {
      kind: "gate",
      id,
      name,
      explanation,
      missing,
      ...(requirements ? { requirements } : {}),
    };
  }
  if (result.reason === "budget") {
    const budget = result.budgets.find(({ id }) => id === result.matchedRuleId);
    const limit = result.limits?.find(({ id }) => id === result.matchedRuleId);
    const held = budget ?? limit;
    if (!held) return null;
    const { id, name } = held;
    return {
      kind: "budget",
      id,
      name,
      explanation: result.explanation,
      missing: [],
      ...(limit && !budget ? { limit: standingDto(limit) } : {}),
    };
  }
  return null;
}
