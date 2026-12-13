import {
  explainLimit,
  holds,
  limitState,
  type BudgetAuthority,
  type LimitState,
} from "./budget-ledger.ts";
import {
  describeEvidence,
  evidenceShortfall,
  type EvidenceReader,
} from "./run-evidence.ts";
import {
  explainGuard,
  guardStates,
  type GuardCall,
  type GuardState,
} from "./loop-guard.ts";
import {
  declaredGateId,
  evidenceOf,
  guardsOf,
  hasContracts,
  isAccountable,
  limitsOf,
  policyDocument,
  type EvidenceNeed,
  simulationRequest,
  type PolicyGate,
  type PolicyRule,
  type Requirement,
} from "./policies.ts";
import {
  coveredParts,
  evaluate,
  type ContractValues,
  type Descriptor,
  type EvaluatedRule,
  type Evaluation,
} from "./evaluator.ts";
import { isPlainJson } from "./json.ts";
import { keyReferenced } from "./keys.ts";
import { pinnedKeys } from "./run-keys.ts";
import {
  describeQueryNeed,
  queryShortfall,
  type HistoryReader,
  type KeyProblem,
  type QueryNeed,
} from "./query-requirement.ts";
import {
  budgetState,
  explainBudget,
  explainGate,
  runContext,
  unmetRequirements,
  type BudgetState,
  type RunContext,
  type Subject,
} from "./runs.ts";

export type SimulationInput = {
  document: unknown;
  descriptor: Descriptor;
  now: Date;
  /**
   * The run this action belongs to. Without one, every gate is unmet and every
   * budget that covers the action holds it.
   */
  run?: RunContext | null;
  /** The authenticated hook caller, including calls outside a step. */
  caller?: string;
  /**
   * The revision the work is at now, as the runtime observes it: read only
   * when a requirement with `subject: revision` needs it. Without one, such
   * a requirement is unmet.
   */
  subject?: Subject | null;
  /**
   * The call's values validated against a declared contract, which typed
   * `where` conditions read. Without them, an allow with `where` never
   * matches, and a deny with `where` does.
   */
  values?: ContractValues | null;
  /**
   * Reads evidence for requirements on it (version 4). Without it, every
   * evidence requirement is unmet.
   */
  evidence?: EvidenceReader | null;
  /**
   * Answers saved queries over finished runs, for requirements on them
   * (engine level 10). Without it, every such requirement is unmet.
   */
  history?: HistoryReader | null;
  /**
   * Why the run's value of a key can't be relied on now, or null: read only
   * for a requirement on the key of a gate that covers the call. Without
   * it, the run's value stands. It is told which parts of a chain the gate
   * covers.
   */
  keyProblem?: KeyProblem | null;
  /**
   * Who counts numeric budgets (version 4): `local` is this run's ledger.
   * Without one, a numeric budget that covers the call holds it.
   */
  budgets?: BudgetAuthority;
  /**
   * The call as the run's ledger records it (version 5): its input digest
   * and the agent it is recorded under, which loop guards compare with the
   * history. Without it, no guard holds the call.
   */
  call?: Pick<GuardCall, "input" | "agent"> | null;
};

/** An evidence requirement a gate still needs, and why, in declared words. */
export type EvidenceShortfall = {
  need: EvidenceNeed;
  index: number;
  reason: string;
};

export type GateResult = {
  id: string;
  name: string;
  /** Whether the gate matched this action at all. */
  applies: boolean;
  missing: Requirement[];
  /** Version 4: evidence requirements still unmet. */
  evidence?: EvidenceShortfall[];
  /** Engine level 10: requirements on saved queries still unmet. */
  queries?: QueryShortfall[];
};

/** A requirement on a saved query a gate still needs, and why. */
export type QueryShortfall = {
  need: QueryNeed;
  index: number;
  reason: string;
};

export type SimulationResult = Evaluation & {
  reason: "explicit_rule" | "gate" | "budget" | "guard" | "no_matching_rule";
  explanation: string;
  gates: GateResult[];
  budgets: BudgetState[];
  /** Version 4: each numeric budget that covers the call, and where it stands. */
  limits?: LimitState[];
  /** Version 5: each loop guard that covers the call, and its streak. */
  guards?: GuardState[];
  warnings: string[];
};

function toEvaluated(rule: PolicyRule | PolicyGate): EvaluatedRule {
  return {
    logicalRuleId: rule.id,
    agentId: rule.agentKey,
    installationId: rule.installationName,
    toolKey: rule.toolKey,
    operationKey: rule.operationKey,
    effect: rule.effect,
    resource: rule.resource,
    conditions: rule.conditions,
    expiresAt: rule.expiresAt ? new Date(rule.expiresAt) : null,
    ...("where" in rule && rule.where ? { where: rule.where } : {}),
  };
}

/**
 * Lower wins. No matching rule is blocked by default, so it is stronger than
 * an allow.
 */
const strength = { deny: 0, none: 1, allow: 2 } as const;

function checkInput({ document, descriptor, now, run }: SimulationInput) {
  if (!Number.isFinite(now.getTime()))
    throw new Error("Simulation clock must be a valid date");
  const parsed = policyDocument.parse(document);
  // The rules were just checked, by the document's own version: only the
  // call and the clock are new. Checking the rules again, as a request's,
  // doubled the cost of every simulation.
  const request = {
    descriptor: simulationRequest.shape.descriptor.parse(descriptor),
    now: simulationRequest.shape.now.parse(now.toISOString()),
  };
  if (!isPlainJson(request.descriptor.params))
    throw new Error("Simulation parameters must be finite plain JSON");
  const effectiveNow = new Date(request.now);
  if (!Number.isFinite(effectiveNow.getTime()))
    throw new Error("Simulation clock must be a valid date");
  return {
    document: parsed,
    descriptor: request.descriptor,
    now: effectiveNow,
    run: run ? runContext.parse(run) : null,
  };
}

/** Reads the revision once, however many requirements ask; a failure is unknown. */
function memo(subject: Subject | null | undefined): Subject | null {
  if (!subject) return null;
  let read: { value: string | null } | null = null;
  const reader = () => {
    if (!read)
      try {
        read = { value: subject() };
      } catch {
        read = { value: null };
      }
    return read.value;
  };
  return Object.assign(reader, {
    problem: () => (read ? (subject.problem?.() ?? null) : null),
  });
}

/** Each gate, whether it covers this action and what it still needs. */
type Checked = ReturnType<typeof checkInput> & {
  subject: Subject | null;
  values: ContractValues | null;
  evidence: EvidenceReader | null;
  history: HistoryReader | null;
  keyProblem: KeyProblem | null;
};

const queriesOf = (gate: PolicyGate): QueryNeed[] =>
  "queries" in gate && gate.queries ? gate.queries : [];

/**
 * Why a key can't be relied on for this call, as this gate covers it: the
 * parts of a chain, or the whole. Null when nothing here can say.
 */
function problemsFor(gate: PolicyGate, checked: Checked): KeyProblem | null {
  const { keyProblem, descriptor, now, values } = checked;
  if (!keyProblem) return null;
  const covered = coveredParts(descriptor, toEvaluated(gate), now, values);
  return (name) => keyProblem(name, covered);
}

/** The requirements on saved queries of a gate that covers the action, unmet. */
function unmetQueries(gate: PolicyGate, checked: Checked, applies: boolean) {
  // A gate that doesn't cover the action never costs a read of the ledger.
  if (!applies) return [];
  const reading = { ...checked, keyProblem: problemsFor(gate, checked) };
  return queriesOf(gate).flatMap((need, index) => {
    const reason = queryShortfall(need, reading);
    return reason === null ? [] : [{ need, index, reason }];
  });
}

/**
 * The evidence requirements of a gate the run hasn't met. One about a key
 * asks first whether the run's value can be relied on for this call.
 */
function unmetEvidence(gate: PolicyGate, checked: Checked, applies: boolean) {
  const keyProblem = applies ? problemsFor(gate, checked) : null;
  return evidenceOf(gate).flatMap((need, index) => {
    const key = keyReferenced(need.subject);
    const problem = key && keyProblem?.(key);
    if (problem) return [{ need, index, reason: problem }];
    const reason = evidenceShortfall(
      need,
      { gate: gate.id, index },
      {
        // A gate that doesn't cover the action never costs a look at the work,
        // nor does a requirement about a key.
        subject:
          applies && need.subject === "revision"
            ? (checked.subject?.() ?? null)
            : null,
        problem: applies ? (checked.subject?.problem?.() ?? null) : null,
        keys: checked.run ? pinnedKeys(checked.run.events) : {},
        now: checked.now,
        evidence: checked.evidence,
        contract: isAccountable(checked.document)
          ? checked.document.evidence[need.evidence]
          : undefined,
      },
    );
    return reason === null ? [] : [{ need, index, reason }];
  });
}

/**
 * Each gate, whether it covers this action and what it still needs. The
 * revision is read only for a gate that covers the action, so a gate
 * elsewhere never costs a look at the work; there it counts as unknown.
 */
function judgeGates(checked: Checked) {
  const { document, descriptor, run, now, subject, values } = checked;
  if (document.version === 1) return [];
  return document.gates.map((gate: PolicyGate) => {
    const covers = evaluate(descriptor, [toEvaluated(gate)], now, values);
    const applies = covers.outcome !== "none";
    const accountable = isAccountable(document);
    const evidence = accountable ? unmetEvidence(gate, checked, applies) : [];
    const queries = accountable ? unmetQueries(gate, checked, applies) : [];
    return {
      gate,
      result: {
        id: gate.id,
        name: gate.name,
        applies,
        missing: unmetRequirements(gate, run, applies ? subject : null),
        ...(accountable ? { evidence } : {}),
        ...(queries.length ? { queries } : {}),
      } satisfies GateResult,
    };
  });
}

const unmet = (result: GateResult) =>
  result.missing.length > 0 ||
  (result.evidence?.length ?? 0) > 0 ||
  (result.queries?.length ?? 0) > 0;

/** Why a gate holds: its receipt requirements, then its evidence ones. */
function gateWords(
  gate: ReturnType<typeof judgeGates>[number],
  checked: Checked,
) {
  const evidence = [
    ...(gate.result.evidence ?? []).map(
      ({ need, reason }) => `${describeEvidence(need)} (${reason})`,
    ),
    ...(gate.result.queries ?? []).map(
      ({ need, reason }) => `${describeQueryNeed(need)} (${reason})`,
    ),
  ];
  const receipts = gate.result.missing.length
    ? hasContracts(checked.document)
      ? explainGate(
          gate.gate,
          gate.result.missing,
          checked.run,
          checked.subject,
        )
      : explainGate(gate.gate, gate.result.missing)
    : null;
  if (!evidence.length) return receipts ?? explainGate(gate.gate, []);
  const said = evidence.join("; ");
  return receipts
    ? `${receipts.replace(/\.$/, "")}; ${said}.`
    : `Gate ${declaredGateId(gate.gate)} needs ${said}.`;
}

type Judged = {
  gates: ReturnType<typeof judgeGates>;
  budgets: BudgetState[];
  limits: LimitState[];
  guards: GuardState[];
};

function explain(
  winner: Evaluation,
  { gates, budgets, limits, guards }: Judged,
  checked: Checked,
): Pick<SimulationResult, "reason" | "explanation"> {
  if (winner.outcome === "none")
    return {
      reason: "no_matching_rule",
      explanation: "No rule matched this descriptor; the default is blocked.",
    };
  const gate = gates.find(({ gate }) => gate.id === winner.matchedRuleId);
  if (gate)
    return {
      reason: "gate",
      // With contracts, the gate also says why each agent's last step fell short.
      explanation: gateWords(gate, checked),
    };
  const budget = budgets.find(({ id }) => id === winner.matchedRuleId);
  if (budget) return { reason: "budget", explanation: explainBudget(budget) };
  const limit = limits.find(({ id }) => id === winner.matchedRuleId);
  if (limit) return { reason: "budget", explanation: explainLimit(limit) };
  const guard = guards.find(({ id }) => id === winner.matchedRuleId);
  if (guard) return { reason: "guard", explanation: explainGuard(guard) };
  return {
    reason: "explicit_rule",
    explanation: `Matched ${winner.matchedRuleId} with effect ${winner.outcome}.`,
  };
}

/**
 * The rules decide alone first. A gate that still needs something, and a
 * budget that is used up or has no run to count in, can then only make that
 * stronger: deny, then blocked by default, then allow. Neither
 * ever allows anything, nor weakens what the rules decided.
 */
export function simulate(input: SimulationInput): SimulationResult {
  const checked: Checked = {
    ...checkInput(input),
    subject: memo(input.subject),
    values: input.values ?? null,
    evidence: input.evidence ?? null,
    history: input.history ?? null,
    keyProblem: input.keyProblem ?? null,
  };
  const { document, descriptor, now, run, values } = checked;
  const gates = judgeGates(checked);
  const ruled = evaluate(
    descriptor,
    document.rules.map(toEvaluated),
    now,
    values,
  );
  const gated = evaluate(
    descriptor,
    gates
      .filter(({ result }) => unmet(result))
      .map(({ gate }) => toEvaluated(gate)),
    now,
    values,
  );
  const budgets =
    document.version === 1
      ? []
      : document.budgets.flatMap(
          (budget) => budgetState(budget, run, input.caller) ?? [],
        );
  const limits = limitsOf(document).flatMap(
    (budget) =>
      limitState(budget, {
        run,
        caller: input.caller,
        call: {
          tool: descriptor.toolKey,
          operation: descriptor.operationKey,
          values,
        },
        now,
        authority: input.budgets ?? null,
      }) ?? [],
  );
  const guards = input.call
    ? guardStates(guardsOf(document), run?.events ?? null, {
        tool: descriptor.toolKey,
        operation: descriptor.operationKey,
        ...input.call,
      })
    : [];
  const candidates: Evaluation[] = [
    ruled,
    ...(gated.outcome === "none" ? [] : [gated]),
    ...budgets
      .filter((budget) => budget.state === "over" || budget.state === "no_run")
      .map((budget) => ({ outcome: budget.effect, matchedRuleId: budget.id })),
    ...limits
      .filter(holds)
      .map((limit) => ({ outcome: limit.effect, matchedRuleId: limit.id })),
    // A loop guard only ever denies; it never allows what the rules didn't.
    ...guards
      .filter((guard) => guard.held)
      .map((guard) => ({ outcome: "deny" as const, matchedRuleId: guard.id })),
  ];
  const winner = candidates.reduce((best, next) =>
    strength[next.outcome] < strength[best.outcome] ? next : best,
  );
  return {
    ...winner,
    ...explain(winner, { gates, budgets, limits, guards }, checked),
    gates: gates.map(({ result }) => result),
    budgets,
    ...(isAccountable(document) ? { limits } : {}),
    ...(document.version === 5 ? { guards } : {}),
    warnings: budgets
      .filter((budget) => budget.state === "warn")
      .map(explainBudget),
  };
}
