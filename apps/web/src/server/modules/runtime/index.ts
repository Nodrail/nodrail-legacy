import "server-only";
import { callerStep, runtimeCaller } from "./caller";
import { randomUUID } from "node:crypto";
import {
  descriptorDigest,
  nonceDigest,
  type ActionStatus,
  type PermitResponse,
} from "@nodrail/sdk/protocol";
import {
  PERMIT_TTL_SECONDS,
  heartbeatInput,
  idempotencyKey,
  permitInput,
  reportInput,
  submitActionInput,
} from "@/contracts/v1/runtime";
import { AppError, parseInput, type RuntimeContext } from "@/server/db/context";
import { ClientReport, DecisionPermit } from "@/server/db/entities";
import { recordRuntimeDecision } from "@/server/modules/audit";
import { reserve } from "@/server/modules/budgets/reserve";
import { readingFor, settle } from "@/server/modules/budgets/settle";
import { consumeIntent } from "@/server/modules/billing/metering";
import { holdOf, placeOf } from "@/server/modules/runs/history";
import { enterRun } from "@/server/modules/runs/steps";
import {
  activePolicy,
  countedPolicy,
  initialFor,
  judge,
  readsRuns,
  type CallerOfCall,
} from "./decide";
import {
  insertRequest,
  holdNoted,
  observe,
  observedOutcome,
  placeWhenAhead,
} from "./records";
import {
  findByKey,
  loadAction,
  toCode,
  toStatus,
  type StatusRow,
} from "./status";
import { recordSubject } from "./subject";
import {
  recordPolicyHeartbeat,
  requirePolicyOwnership,
} from "./policy-revision";
import { pauseReplayDigest, refuseSubmission } from "./pause-decisions";
import { touch } from "./touch";
import { stoppedPermit, stoppedSubmission } from "./stop-decisions";
import {
  blocked,
  deniedPermit,
  descriptorOf,
  pausedPermit,
} from "./permit-decisions";
import { recordSubmitDenial, stopForGuard } from "./guard-decisions";

/**
 * A repeat of the same call returns its first result and never a second one.
 * A key the host already used for a call it decided is another request.
 */
async function replay(
  context: RuntimeContext,
  existing: StatusRow,
  digest: string,
) {
  const same = existing.pause_replay_digest
    ? existing.pause_replay_digest === pauseReplayDigest(context, digest)
    : existing.descriptor_digest === digest;
  if (
    !same ||
    existing.decided_by === "host" ||
    existing.agent_id !== context.agentId
  )
    throw new AppError("IDEMPOTENCY_CONFLICT");
  await context.manager.query(
    `UPDATE nodrail.action_requests
     SET attempt_count = attempt_count + 1, last_attempt_at = clock_timestamp()
     WHERE workspace_id = $1 AND id = $2`,
    [context.workspaceId, existing.id],
  );
  return toStatus(existing, context);
}

/** A submitted call, which is only counted in a run it names. */
function submitted(rawInput: unknown) {
  const input = parseInput(submitActionInput, rawInput);
  if (input.count_only && !input.run) throw new AppError("INVALID_INPUT");
  return input;
}

/**
 * Records what the agent wants to do and what the rules say. READY only means a
 * permit may be requested: nothing here lets a tool run.
 */
export async function submitAction(
  context: RuntimeContext,
  rawKey: unknown,
  rawInput: unknown,
): Promise<ActionStatus> {
  await requirePolicyOwnership(context);
  const key = parseInput(idempotencyKey, rawKey);
  const {
    agent,
    adapter_version: adapterVersion,
    run: declared,
    count_only: countOnly,
    ...descriptor
  } = submitted(rawInput);
  const caller = await runtimeCaller(context, agent);
  context = caller.context;
  if (caller.refusal)
    return refuseSubmission(caller, {
      key,
      descriptor,
      runKey: declared?.key,
    });
  const digest = descriptorDigest(context.installationId, descriptor);
  await touch(context, adapterVersion);

  const known = await findByKey(context, key);
  if (known) return replay(context, known, digest);

  const stopped = await stoppedSubmission(
    context,
    { key, adapterVersion, descriptor, runKey: declared?.key },
    (row) => replay(context, row, digest),
  );
  if (stopped) return stopped;

  const policy = countedPolicy(await activePolicy(context), countOnly);
  const place = declared
    ? await enterRun(
        context,
        // Its key and keys; its step as the caller is admitted.
        { ...declared, step: callerStep(caller, declared.step) },
        readsRuns(policy),
      )
    : null;
  const decided = await judge(context, policy, descriptor, {
    place,
    caller: { agent: caller.agent, enrolled: caller.enrolled },
  });
  const { policyVersionId, verdict } = decided;
  const evaluation = initialFor[verdict.outcome];
  const hold = holdOf(verdict);

  const id = randomUUID();
  const inserted = await insertRequest(context, {
    id,
    key,
    adapterVersion,
    descriptor,
    digest,
    policyVersionId,
    accessEpoch: caller.epoch,
    evaluation,
    place,
    hold,
    countOnly,
  });
  if (!inserted) {
    const winner = await findByKey(context, key);
    if (!winner) throw new AppError("BUSY");
    return replay(context, winner, digest);
  }
  await recordSubject(context, id, "submit", declared?.subject);

  // The run it runs in is charged for it.
  if (!countOnly) await consumeIntent(context);
  const held = await holdNoted(context, { id, hold }, caller.agent, place);
  if (evaluation === "denied")
    await recordSubmitDenial(context, { id, policyVersionId, verdict, held });
  await stopForGuard(context, verdict, place, policy.guardKeys);
  await observe(
    context,
    descriptor,
    id,
    observedOutcome(evaluation, verdict.outcome === "none"),
  );
  return toStatus(await loadAction(context, id), context);
}

export async function getActionStatus(
  context: RuntimeContext,
  actionId: string,
): Promise<ActionStatus & { policy_skew?: boolean | null }> {
  return toStatus(await loadAction(context, actionId), context);
}

export async function findActionByKey(
  context: RuntimeContext,
  rawKey: unknown,
): Promise<ActionStatus> {
  const row = await findByKey(context, parseInput(idempotencyKey, rawKey));
  if (!row) throw new AppError("NOT_FOUND");
  return toStatus(row, context);
}

/**
 * The same decision the submit made, against the state now: the active
 * version, and the run's history as it stands, so a builder that has started
 * again since then closes its gate again.
 */
async function recheck(
  context: RuntimeContext,
  row: StatusRow,
  caller: CallerOfCall,
  countOnly: boolean | undefined,
) {
  const descriptor = descriptorOf(row);
  const policy = countedPolicy(await activePolicy(context), countOnly);
  const place = await placeOf(context, row.id, readsRuns(policy));
  const judged = await judge(context, policy, descriptor, {
    place,
    beforeActionId: row.id,
    lock: true,
    caller,
  });
  return { ...judged, place, guardKeys: policy.guardKeys };
}

async function issuePermit(
  context: RuntimeContext,
  row: StatusRow,
  policyVersionId: string,
  input: { nonce: string; subject?: string | null },
) {
  const { nonce } = input;
  const [times]: { issued_at: Date; expires_at: Date }[] =
    await context.manager.query(
      `SELECT clock_timestamp() AS issued_at,
              clock_timestamp() + make_interval(secs => $1) AS expires_at`,
      [PERMIT_TTL_SECONDS],
    );
  if (!times) throw new AppError("BUSY");
  const permitId = randomUUID();
  await context.manager.insert(DecisionPermit, {
    id: permitId,
    workspaceId: context.workspaceId,
    actionRequestId: row.id,
    policyVersionId,
    credentialId: context.credentialId,
    issuedAt: times.issued_at,
    expiresAt: times.expires_at,
    claimNonceDigest: nonceDigest(nonce),
  });
  await recordSubject(context, row.id, "permit", input.subject);
  const response: PermitResponse = {
    code: "ALLOW",
    permit_id: permitId,
    action_id: row.id,
    action_digest: row.action_digest,
    installation_id: context.installationId,
    claim_nonce: nonce,
    policy_version_id: policyVersionId,
    access_epoch: row.current_epoch,
    issued_at: times.issued_at.toISOString(),
    expires_at: times.expires_at.toISOString(),
  };
  return { response, permit: { id: permitId, expiresAt: times.expires_at } };
}

/**
 * The one place a tool can be cleared to run. Everything is checked again here,
 * against live state, and the action row lock allows a single permit ever.
 */
export async function requestPermit(
  context: RuntimeContext,
  actionId: string,
  rawInput: unknown,
): Promise<PermitResponse> {
  await requirePolicyOwnership(context);
  const input = parseInput(permitInput, rawInput);
  const action = await loadAction(context, actionId);
  const { manager, workspaceId, environmentId } = context;
  const caller = await runtimeCaller(context, action.agent_key);
  const { agentId } = caller.context;
  if (agentId !== action.agent_id) throw new AppError("FORBIDDEN");
  context = caller.context;
  await manager.query(
    `SELECT 1 FROM nodrail.action_requests
     WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, actionId],
  );
  const row = await loadAction(context, actionId);
  await touch(context);

  // The host decided it and it ran, or didn't, there: never cleared here.
  if (row.decided_by === "host") throw new AppError("DECIDED_ON_HOST");
  if (row.action_digest !== input.action_digest)
    throw new AppError("ACTION_CHANGED");
  if (caller.refusal) return pausedPermit(caller, row);

  const { code, reason } = toCode(row);
  if (code === "PERMIT_ISSUED") throw new AppError("PERMIT_ALREADY_ISSUED");
  if (code !== "READY") return blocked(row, code, reason);

  const place = await placeOf(context, row.id, false);
  if (await stoppedPermit(context, row, place, descriptorOf(row)))
    return blocked(row, "DENIED", "run_stopped");

  const { policyVersionId, verdict, ...judged } = await recheck(
    context,
    row,
    { agent: caller.agent, enrolled: caller.enrolled },
    input.count_only,
  );
  const decision = {
    actionRequestId: row.id,
    agentId,
    environmentId,
    policyVersionId,
    matchedLogicalRuleId: verdict.matchedRuleId ?? undefined,
  };
  if (verdict.outcome === "deny")
    return deniedPermit(context, row, { ...judged, verdict, decision });
  // Only an allow counts: anything else since the submit closes it.
  if (verdict.outcome !== "allow")
    return blocked(
      row,
      "INVALIDATED",
      holdOf(verdict) ? "run_changed" : "policy_changed",
    );

  const { response, permit } = await issuePermit(
    context,
    row,
    policyVersionId,
    input,
  );
  // Still holding the windows the decision counted in: nothing came between.
  await reserve(context, row.id, permit, verdict.admission);
  await placeWhenAhead(context, row.id);
  await recordRuntimeDecision(context, {
    ...decision,
    eventType: "authorization.permit_issued",
    decisionCode: "allowed_by_rule",
  });
  return response;
}

/**
 * Labelled as the client's word. It never changes a decision; its first
 * report settles the budgets the permit reserved (success consumes, failure
 * releases, unknown keeps counting), and its measured amounts feed the
 * measured budgets that sum them. `details` never reach a budget.
 */
export async function reportOutcome(
  context: RuntimeContext,
  actionId: string,
  rawInput: unknown,
): Promise<{ recorded: true }> {
  const input = parseInput(reportInput, rawInput);
  const row = await loadAction(context, actionId);
  // Outcomes inherit the action's admitted identity even when host metadata
  // is absent or changed after the tool ran.
  context = { ...context, agentId: row.agent_id };
  if (input.permit_id) {
    const [permit]: unknown[] = await context.manager.query(
      `SELECT 1 FROM nodrail.decision_permits
       WHERE workspace_id = $1 AND id = $2 AND action_request_id = $3`,
      [context.workspaceId, input.permit_id, row.id],
    );
    if (!permit) throw new AppError("INVALID_INPUT");
  }
  await touch(context);
  // Only the amounts a budget this action reserved sums; nothing else.
  const reading = await readingFor(
    context,
    { actionId: row.id },
    input.measured ?? [],
    {
      tokens: input.tokens,
      filter: row.decided_by === "host",
    },
  );
  const inserted = await context.manager
    .createQueryBuilder()
    .insert()
    .into(ClientReport)
    .values({
      workspaceId: context.workspaceId,
      installationId: context.installationId,
      actionRequestId: row.id,
      permitId: input.permit_id ?? null,
      clientReportKey: input.report_key,
      outcome: input.outcome,
      detailsSafe: input.details ?? {},
    })
    .orIgnore()
    .returning(["id"])
    .execute();
  // A repeated report changes nothing; a later one with another key finds
  // the reservations settled already: the first word stands.
  if (inserted.raw.length)
    await settle(context, { actionId: row.id }, input.outcome, reading);
  return { recorded: true };
}

export async function recordHeartbeat(
  context: RuntimeContext,
  rawInput: unknown,
): Promise<{ recorded: true }> {
  const input = parseInput(heartbeatInput, rawInput);
  if (input.policy_digest !== undefined)
    await recordPolicyHeartbeat(context, input.policy_digest);
  await touch(context, input.adapter_version);
  return { recorded: true };
}
