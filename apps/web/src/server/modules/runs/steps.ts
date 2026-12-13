import "server-only";
import { onlyShared } from "@/server/modules/keys";
import { fingerprint, MAX_STEP_AGE } from "@nodrail/sdk/protocol";
import { fixedReading } from "@nodrail/sdk/receipts";
import type { z } from "zod";
import { runInput, stepInput } from "@/contracts/v1/runtime";
import type {
  ReceiptContract,
  ReceiptReading,
} from "@/contracts/v1/shapes-engine";
import { AppError, parseInput, type RuntimeContext } from "@/server/db/context";
import { consumeStep } from "@/server/modules/billing/metering";
import {
  answerReason,
  keepReceiptEvent,
  outOfDate,
  keptReading,
  namedRevision,
  readDeclaredReceipt,
  receiptRecord,
  sameReading,
  staleReceipt,
  usable,
  type Capture,
} from "@/server/modules/contracts/runtime-receipts";
import { callerStep, runtimeCaller } from "@/server/modules/runtime/caller";
import {
  pinnedRevision,
  requirePolicyOwnership,
} from "@/server/modules/runtime/policy-revision";
import { touch } from "@/server/modules/runtime/touch";
import { SHARED_ONLY } from "@/server/db/receipt-scrub";
import {
  liveRunPolicy,
  liveRunPolicyIn,
  type Place,
  type ReceiptRecord,
} from "./history";
import { nextSeq, orGap, requireWholeText } from "./gaps";

/** A run's shared keys, by name, as its hook sent them. */
type RunKeys = Record<string, string>;

/**
 * The run this installation declares, created on first use and locked until
 * the call ends, so two decisions in one run never read the same history and
 * every event's place follows the order it committed in.
 */
async function lockRun(context: RuntimeContext, key: string, keys: RunKeys) {
  const [row]: { id: string }[] = await context.manager.query(
    `INSERT INTO nodrail.runs
       (workspace_id, environment_id, installation_id, key, keys)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, environment_id, installation_id, key) DO UPDATE
     SET last_activity_at = clock_timestamp(),
         keys = EXCLUDED.keys || runs.keys
     RETURNING id`,
    [
      context.workspaceId,
      context.environmentId,
      context.installationId,
      key,
      keys,
    ],
  );
  if (!row) throw new AppError("BUSY");
  return row.id;
}

/**
 * The same run without holding it. Rules alone never read history, so
 * nothing needs to wait: the activity time moves only if no one else holds
 * the row, and they are moving it anyway.
 */
async function linkRun(context: RuntimeContext, key: string, keys: RunKeys) {
  const { manager, workspaceId, environmentId, installationId } = context;
  const scope = [workspaceId, environmentId, installationId, key];
  const find = async () => {
    const [row]: { id: string; known: boolean }[] = await manager.query(
      `SELECT id, keys ?& ARRAY(SELECT jsonb_object_keys($5::jsonb)) AS known
       FROM nodrail.runs
       WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
         AND key = $4`,
      [...scope, keys],
    );
    return row;
  };
  // Looked up first: an insert, even one that does nothing, waits for a
  // call that is moving the same run's activity time.
  let found = await find();
  if (!found) {
    await manager.query(
      `INSERT INTO nodrail.runs
         (workspace_id, environment_id, installation_id, key, keys)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id, environment_id, installation_id, key) DO NOTHING`,
      [...scope, keys],
    );
    found = await find();
  }
  if (!found) throw new AppError("BUSY");
  const runId = found.id;
  // A key keeps its first value. A new one is written even if another call
  // holds the row: it waits.
  if (!found.known)
    await manager.query(
      `UPDATE nodrail.runs SET keys = $3::jsonb || keys, last_activity_at = clock_timestamp()
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, runId, keys],
    );
  else
    await manager.query(
      `UPDATE nodrail.runs SET last_activity_at = clock_timestamp()
       WHERE id = (SELECT id FROM nodrail.runs WHERE workspace_id = $1 AND id = $2
                   FOR NO KEY UPDATE SKIP LOCKED)`,
      [workspaceId, runId],
    );
  return runId;
}

/**
 * A step belongs to the agent it was first recorded with, and to no other.
 * `counted` steps use the workspace's step allowance when first recorded:
 * those reported on their own. A step an action names is paid for by the
 * action.
 */
async function ensureStep(
  context: RuntimeContext,
  runId: string,
  step: { id: string; agent: string },
  counted = false,
) {
  const created: unknown[] = await context.manager.query(
    `INSERT INTO nodrail.run_steps
       (workspace_id, run_id, step_key, agent, installation_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, run_id, step_key) DO NOTHING
     RETURNING 1`,
    [context.workspaceId, runId, step.id, step.agent, context.installationId],
  );
  if (counted && created.length) await consumeStep(context);
  const [row]: {
    agent: string;
    installation_id: string;
    finished_at: Date | null;
    verdict: string | null;
    receipt: object;
  }[] = await context.manager.query(
    `SELECT agent, installation_id, finished_at, verdict, receipt
     FROM nodrail.run_steps
     WHERE workspace_id = $1 AND run_id = $2 AND step_key = $3`,
    [context.workspaceId, runId, step.id],
  );
  // Runs are the installation's own, so this holds; checked all the same.
  if (!row || row.installation_id !== context.installationId)
    throw new AppError("NOT_FOUND");
  if (row.agent !== step.agent) throw new AppError("INVALID_INPUT");
  return row;
}

/**
 * Enters the run an intent declares, and its step if it names one. The run
 * is locked only when decisions read its history (`lock`).
 */
export async function enterRun(
  context: RuntimeContext,
  run: z.infer<typeof runInput>,
  lock: boolean,
): Promise<Place> {
  const runId = await (lock ? lockRun : linkRun)(
    context,
    run.key,
    await onlyShared(context, run.keys),
  );
  const step = run.step ?? null;
  if (step) await ensureStep(context, runId, step);
  return { runId, key: run.key, step };
}

type Input = z.infer<typeof stepInput>;
type Receipt = NonNullable<Input["receipt"]>;

/** What a finish stores, and for a declared receipt, how it was read. */
type Read = {
  verdict: string | null;
  receipt: {
    findings: string[];
    usage: { tokens?: number; usd?: number };
    contract?: ReceiptRecord;
    /** The contract's value holds only what it shares: lists may show it. */
    text?: typeof SHARED_ONLY;
    /** Read with an out-of-date contract: shown so, and replaceable. */
    stale?: true;
  };
  declared: { contract: ReceiptContract; reading: ReceiptReading } | null;
  /** The hook read it with another contract, or none: setup is out of date. */
  stale?: boolean;
};

/**
 * The contract a declared receipt is read with: Cloud's, or the earlier
 * revision a hook with an out-of-date setup checked it against, when Cloud
 * still keeps it. Either way an out-of-date read is marked, so the gate
 * stays closed (it asks for Cloud's revision) and the hook tells the
 * person to run nodrail apply instead of asking the agent to resend.
 */
async function declaredContract(
  context: RuntimeContext,
  sent: Receipt | undefined,
  contract: ReceiptContract | undefined,
) {
  if (!contract) return null;
  const stale = staleReceipt(sent, contract);
  const earlier = stale ? await namedRevision(context, sent, contract) : null;
  return { contract: earlier ?? contract, stale };
}

/** A receipt read with the default shape: the block as written, or the hook's reading. */
const defaultReading = (sent: Receipt | undefined) =>
  sent && "verdict" in sent
    ? sent
    : fixedReading(sent && "text" in sent ? sent.text : null);

/**
 * A hook sends the block as written, or a declared receipt it checked; it
 * is read here. An agent with a declared receipt contract in the live
 * policy is read against it by the engine's reader, and only what
 * `keptReading` leaves is kept; any other with the default shape, as
 * before, keeping its verdict, findings and usage, never its notes.
 */
function readReceipt(
  sent: Receipt | undefined,
  agent: string,
  declared: { contract: ReceiptContract; stale: boolean } | null,
  via: Capture,
): Read {
  if (declared) {
    const { contract, stale } = declared;
    const reading = keptReading(
      readDeclaredReceipt(sent, contract, agent),
      contract,
    );
    const valid = reading.state === "valid";
    return {
      // Read with another revision, its verdict counts for nothing.
      verdict: valid && !stale ? reading.verdict : null,
      receipt: {
        findings: [],
        usage: valid ? reading.usage : {},
        contract: receiptRecord(reading, contract, via),
        text: SHARED_ONLY,
        ...(stale ? { stale: true as const } : {}),
      },
      declared: { contract, reading },
      stale,
    };
  }
  // A checked receipt for an agent with no contract now: the hook's
  // contract is out of date. It counts for nothing and may be replaced.
  if (sent && "checked" in sent)
    return {
      verdict: null,
      receipt: { findings: [], usage: {}, stale: true },
      declared: null,
      stale: true,
    };
  const { verdict, findings, usage } = defaultReading(sent);
  return { verdict, receipt: { findings, usage }, declared: null };
}

/** What a finish answers: a declared receipt's state, and why it isn't usable. */
export type StepAnswer = {
  recorded: true;
  receipt?: {
    state: ReceiptReading["state"];
    reason: string | null;
    /** Read with an out-of-date contract: the person runs nodrail apply. */
    stale?: true;
  };
};

const answerOf = (read: Read): StepAnswer => {
  if (read.declared)
    return {
      recorded: true,
      receipt: {
        state: read.declared.reading.state,
        reason: answerReason(read.declared.reading, read.declared.contract),
        ...(read.stale ? { stale: true as const } : {}),
      },
    };
  return read.stale
    ? {
        recorded: true,
        receipt: { state: "invalid", reason: NO_CONTRACT, stale: true },
      }
    : { recorded: true };
};

/** What a checked receipt for an agent with no contract is answered. */
const NO_CONTRACT =
  "this agent has no receipt contract now: the hook's is out of date";

type Stored = { verdict: string | null; receipt: object };

const sameFinish = (first: Stored, read: Read) => {
  const stored = first.receipt as Read["receipt"];
  if (stored.contract && read.receipt.contract)
    return sameReading(stored.contract, read.receipt.contract);
  return (
    first.verdict === read.verdict &&
    fingerprint(first.receipt) === fingerprint(read.receipt)
  );
};

/**
 * What a finish keeps. An older hook sends no age, so it finished just now;
 * the most there is means nobody knows, which is kept as such.
 */
const finishOf = (
  { revision, age = 0 }: { revision?: string; age?: number },
  read: Read,
  keys: RunKeys | null,
) => ({
  read,
  keys,
  revision: revision ?? null,
  ...(age >= MAX_STEP_AGE ? { age: 0, undated: true } : { age, undated: null }),
});

/**
 * Writes a finish: the first one, or one replacing a declared receipt that
 * wasn't usable (invalid or missing), so an agent whose hand-back was
 * refused can send it again. A usable finish is final. It finished `age`
 * seconds before now, by this database's clock; a start is stamped when it
 * arrives, so one that came as late is moved back with it. It counts for the
 * keys first sent with it, and of those only what a finish replacing it says
 * too. An UPDATE answers with its rows and
 * how many it changed.
 */
async function writeFinish(
  context: RuntimeContext,
  where: unknown[],
  finish: ReturnType<typeof finishOf>,
  replace: boolean,
) {
  const { read, keys, revision, age, undated } = finish;
  const [, written]: [unknown, number] = await context.manager.query(
    `UPDATE nodrail.run_steps
     SET finished_at = finish.at, finished_seq = ${nextSeq},
         started_at = CASE WHEN started_at > finish.at THEN finish.at
                           ELSE started_at END,
         verdict = $4, receipt = $5::jsonb, revision = $6,
         keys = CASE WHEN keys IS NULL THEN $8::jsonb ELSE (
           SELECT coalesce(jsonb_object_agg(kept.key, kept.value), '{}')
           FROM jsonb_each(keys) kept
           WHERE $8::jsonb -> kept.key = kept.value) END,
         undated = $9,
         arrived_at = clock_timestamp()
     FROM (SELECT clock_timestamp() - make_interval(secs => $7) AS at) finish
     WHERE workspace_id = $1 AND run_id = $2 AND step_key = $3
       AND ${
         replace
           ? `finished_at IS NOT NULL
              AND (receipt->'contract'->>'state' IN ('invalid', 'missing')
                   OR receipt->>'stale' = 'true')`
           : "finished_at IS NULL"
       }`,
    [
      ...where,
      read.verdict,
      JSON.stringify(read.receipt),
      revision,
      age,
      keys,
      undated,
    ],
  );
  return written > 0;
}

/**
 * Whether a declared finish may replace the one kept: only one the gate
 * can't use, invalid, missing, or read with an out-of-date contract.
 */
function replaceable(first: Stored, read: Read) {
  const kept = first.receipt as Read["receipt"];
  if (kept.stale === true) return true;
  return (
    read.declared !== null &&
    kept.contract !== undefined &&
    !usable(kept.contract)
  );
}

/**
 * A step starting or finishing. Repeating an event changes nothing. Once a
 * step finished with a usable receipt, finishing it again with a different
 * one is refused, so that history never changes; the hand-back's dedupe
 * relies on it. A declared receipt's reading is answered, so a hook can
 * refuse a hand-back with its reason.
 */
async function runPolicyForStep(
  { context, refusal }: Awaited<ReturnType<typeof runtimeCaller>>,
  digest?: string,
) {
  if (refusal) throw new AppError("FORBIDDEN", refusal);
  await requirePolicyOwnership(context);
  const pinned = digest ? await pinnedRevision(context, digest) : undefined;
  if (context.enrollmentProjectId && !pinned) throw new AppError("NOT_FOUND");
  if (!digest) return liveRunPolicyIn(context, context.environmentId);
  return liveRunPolicy(pinned?.run_policy);
}

export async function recordStep(
  context: RuntimeContext,
  rawInput: unknown,
): Promise<StepAnswer> {
  return orGap(context, [rawInput], () => storeStep(context, rawInput));
}

async function storeStep(
  context: RuntimeContext,
  rawInput: unknown,
): Promise<StepAnswer> {
  const input = parseInput(stepInput, rawInput);
  requireWholeText(input);
  const caller = await runtimeCaller(context, input.agent);
  context = caller.context;
  input.step = callerStep(caller, input.step);
  await touch(context);
  const policy = await runPolicyForStep(caller, input.policy_digest);
  const place = await enterRun(context, input.run, policy !== null);
  const current = await ensureStep(context, place.runId, input.step, true);
  const where = [context.workspaceId, place.runId, input.step.id];
  if (input.event === "started") {
    // A step reported finished before it was seen starting stays finished.
    await context.manager.query(
      `UPDATE nodrail.run_steps
       SET started_at = clock_timestamp(), started_seq = ${nextSeq}
       WHERE workspace_id = $1 AND run_id = $2 AND step_key = $3
         AND started_at IS NULL AND finished_at IS NULL`,
      where,
    );
    return { recorded: true };
  }
  const { agent } = input.step;
  const read = readReceipt(
    input.receipt,
    agent,
    await declaredContract(context, input.receipt, policy?.receipts?.[agent]),
    input.via ?? "stop",
  );
  // Only the first finish writes; a repeat, even a concurrent one, compares.
  const keys = input.step_keys
    ? await onlyShared(context, input.step_keys)
    : null;
  const finish = finishOf(input, read, keys);
  let written =
    !current.finished_at && (await writeFinish(context, where, finish, false));
  if (!written) {
    const first = await ensureStep(context, place.runId, input.step);
    if (!sameFinish(first, read)) {
      written =
        replaceable(first, read) &&
        (await writeFinish(context, where, finish, true));
      if (!written) throw new AppError("IDEMPOTENCY_CONFLICT");
    }
  }
  if (written && read.declared && read.receipt.contract)
    await keepReceiptEvent(
      context,
      { runId: place.runId, step: input.step.id, agent },
      {
        ...read.declared,
        // Read with an out-of-date contract, the event says so, never a verdict.
        reading: read.stale
          ? outOfDate(read.declared.contract)
          : read.declared.reading,
        record: read.receipt.contract,
      },
    );
  return answerOf(read);
}

/**
 * The receipt contract Cloud reads `agent`'s receipts with now, for a hook
 * that has no current copy. Null when the agent has none.
 */
export async function receiptContractFor(
  context: RuntimeContext,
  agent: string | null,
) {
  if (!agent || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(agent))
    throw new AppError("INVALID_INPUT");
  // The machine asks, for the agent whose steps it records.
  const policy = await runPolicyForStep(await runtimeCaller(context));
  const found = policy?.receipts?.[agent];
  if (!found) return { contract: null };
  // What a hook reads a receipt with, and nothing else of the policy.
  const { name, format, header, contract, shape } = found;
  return { contract: { name, format, header, contract, shape } };
}
