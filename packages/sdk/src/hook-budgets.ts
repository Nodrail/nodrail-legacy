import { randomUUID } from "node:crypto";
import type { SharedBudgetClaim } from "./budget-claims.ts";
import { z } from "zod";
import {
  admissionAmount,
  type BudgetAuthority,
  type LimitState,
} from "./budget-ledger.ts";
import { ACCESS_TIMEOUT_MS } from "./access-check.ts";
import { callKey } from "./decision-report.ts";
import type { DecisionTarget } from "./decision-destination.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { readingFields } from "./outcome-readings.ts";
import { BUDGET_LABELS, limitsOf } from "./policies.ts";
import { stepOf } from "./run-hook.ts";
import { callPlaces, type Environment } from "./run-key.ts";
import { ask, Unanswered, type Reach } from "./hook-unreachable.ts";
import { holdingBudgets } from "./unreachable-entries.ts";
import type { Step } from "./run-steps.ts";

const response = z.object({
  expires_at: z.iso.datetime({ offset: true }).nullable(),
  reason: z.string().optional(),
  limits: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      label: z.enum(Object.keys(BUDGET_LABELS) as [keyof typeof BUDGET_LABELS]),
      unit: z.string(),
      limit: z.number(),
      used: z.number(),
      reserved: z.number(),
      unknown: z.number(),
      unread: z.number(),
      amount: z.number().nullable(),
      state: z.enum(["ok", "over", "unknown", "no_run"]),
      effect: z.literal("deny"),
      resets: z.string().nullable(),
    }),
  ),
});

const startReply = z.object({
  claim_id: z.uuid().nullable(),
  expires_at: response.shape.expires_at,
  started_at: response.shape.expires_at,
});

type RemoteOptions = {
  destination: DecisionTarget;
  env: Environment;
  policyDigest: string | null;
  onClaim?: (claim: SharedBudgetClaim) => void;
  /** With entries marked `unreachable: allow`: what goes ahead unanswered. */
  reach?: Reach | null;
  /** The budgets a call went ahead past, unanswered. */
  onUnanswered?: (ids: string[]) => void;
};

function unavailable(reason: string): BudgetAuthority {
  return {
    shared: (_budget, _call, state) => ({
      ...state,
      state: "unavailable",
      reason,
    }),
  };
}

function fromReply(
  reply: z.infer<typeof response>,
  ids: Set<string>,
): BudgetAuthority {
  if (reply.reason) return unavailable(reply.reason);
  const byId = new Map(reply.limits.map((limit) => [limit.id, limit]));
  if ([...ids].some((id) => !byId.has(id)))
    return unavailable(
      "The control plane did not confirm every shared budget.",
    );
  const blocking = reply.limits.find((limit) => limit.state !== "ok");
  if (!blocking && !reply.expires_at)
    return unavailable("The control plane did not grant a budget lease.");
  return {
    shared: (budget, _call, fallback): LimitState => {
      if (
        !blocking &&
        reply.expires_at &&
        Date.parse(reply.expires_at) > Date.now()
      )
        return byId.get(budget.id) ?? { ...fallback, state: "unavailable" };
      // When admission is atomic a refused budget also blocks other views of the call.
      return (
        blocking ?? {
          ...fallback,
          state: "unavailable",
          reason: "The shared budget lease expired.",
        }
      );
    },
  };
}

function requirements(
  stdin: string,
  options: LocalHookOptions,
  run: LocalHookOptions["run"],
) {
  const calls = new Map<string, { tool: string; operation: string }>();
  const ids = new Set<string>();
  const amounts: [string, number][] = [];
  const each = new Map<string, { tool: string; operation: string }>();
  const runIds = new Set<string>();
  judgeToolCall(stdin, {
    ...options,
    run,
    observe: null,
    budgets: {
      shared: (budget, call, fallback) => {
        const { tool, operation } = call;
        const name = `${tool}.${operation}`;
        calls.set(name, { tool, operation });
        ids.add(budget.id);
        if (budget.per !== "day") {
          each.set(name, { tool, operation });
          runIds.add(budget.id);
        }
        const amount = admissionAmount(budget, call);
        if (
          budget.measure.kind === "sum" &&
          budget.source === "admission" &&
          amount !== null
        )
          amounts.push([budget.id, amount]);
        return fallback;
      },
    },
  });
  return {
    all: { calls, ids, amounts },
    /** What a second run of the call is asked for: its budgets for each run. */
    perRun: {
      calls: each,
      ids: runIds,
      amounts: amounts.filter(([id]) => runIds.has(id)),
    },
  };
}

type Asked = ReturnType<typeof requirements>["all"];

function budgetRequest(
  config: RemoteOptions,
  path: "reserve" | "start",
  body: object,
  send: typeof fetch,
) {
  const { url, credential } = config.destination;
  return ask(
    config.reach ?? null,
    (signal) =>
      send(`${url}/api/v1/runtime/budgets/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      }),
    {
      // Past a time-out, budgets marked `unreachable: allow` go ahead
      // uncounted, so with any the control plane has an access check's time.
      timeoutMs: path === "reserve" && config.reach ? ACCESS_TIMEOUT_MS : 500,
      counts: true,
    },
  );
}

/** Whether one run's reservation lets the call go on, and what its budgets say. */
type Reserved = { goesOn: boolean; authority: BudgetAuthority };

/**
 * The call's shared budgets when the control plane didn't answer: each
 * goes ahead uncounted if every one is marked `unreachable: allow`, else
 * the call is held as it always was.
 */
function unanswered(config: RemoteOptions, ids: Set<string>): Reserved {
  const { reach } = config;
  if (!reach || holdingBudgets(reach.document, ids).length)
    return {
      goesOn: false,
      authority: unavailable(
        "The control plane could not confirm the reservation.",
      ),
    };
  config.onUnanswered?.([...ids]);
  return {
    goesOn: true,
    authority: {
      shared: (_budget, _call, fallback) => ({ ...fallback, state: "ok" }),
    },
  };
}

/**
 * Reserves the call's shared budgets, in the project's run and, when it runs
 * in another, in that one too: a budget for each run holds in both, as local
 * ones do. Either refusal refuses the call, and what was claimed before it is
 * given back with the call's other claims. The control plane reserves every
 * shared budget on the operations it is sent, so the second request has only
 * those a budget for each run counts; a daily budget on the same operation
 * counts the call twice rather than leaving a run out.
 */
async function authorityFor(
  {
    stdin,
    event,
    options,
  }: {
    stdin: string;
    event: Record<string, unknown>;
    options: LocalHookOptions;
  },
  config: RemoteOptions,
  send: typeof fetch,
): Promise<BudgetAuthority> {
  const { work, project } = callPlaces(event, config.env);
  const { run } = project ?? work;
  const step = stepOf(event, options);
  const { all, perRun } = requirements(
    stdin,
    options,
    run ? { run, step, events: [] } : null,
  );
  if (!all.ids.size) return "local";
  const key = callKey(options.keyHost ?? options.host ?? "claude-code", event);
  const { policyDigest } = config;
  if (!key || !policyDigest)
    return unavailable(
      "The host could not identify this call or its policy revision.",
    );
  const reserve = (asked: Asked, at: string | null, fingerprint: string) =>
    reserveIn(
      asked,
      { key: fingerprint, run: at, step: at ? step : null },
      {
        ...config,
        policyDigest,
        agent: options.caller,
        document: options.document,
      },
      send,
    ).catch((error: unknown) => {
      if (error instanceof Unanswered && error.because !== "busy")
        return unanswered(config, asked.ids);
      if (error instanceof Unanswered)
        return {
          goesOn: false,
          authority: unavailable(
            "The control plane is busy with other calls. Retry it.",
          ),
        };
      throw error;
    });
  const first = await reserve(all, run, key);
  if (!first.goesOn || work.run === run || !perRun.ids.size)
    return first.authority;
  const second = await reserve(perRun, work.run, `${key}#work`);
  return second.goesOn ? first.authority : second.authority;
}

/** One run's reservation, started: a claim, or why there is none. */
async function reserveIn(
  { calls, ids, amounts }: Asked,
  { key, run, step }: { key: string; run: string | null; step: Step | null },
  config: RemoteOptions & {
    policyDigest: string;
    agent?: string;
    document: LocalHookOptions["document"];
  },
  send: typeof fetch,
): Promise<Reserved> {
  const answer = await budgetRequest(
    config,
    "reserve",
    {
      call_fingerprint: key,
      policy_digest: config.policyDigest,
      agent: config.agent,
      calls: [...calls.values()],
      budget_ids: [...ids],
      ...(amounts.length ? { amounts: Object.fromEntries(amounts) } : {}),
      ...(run ? { run: { key: run, step: step ?? undefined } } : {}),
    },
    send,
  );
  if (!answer.ok) throw new Error("Reservation failed");
  const reply = response.parse(await answer.json());
  const authority = fromReply(reply, ids);
  if (!canStart(reply, ids)) return { goesOn: false, authority };
  // Reserved, the control plane answered: a start it doesn't answer blocks.
  const claim = await startLease(config, key, reply.expires_at, send).catch(
    (error: unknown) => {
      if (error instanceof Unanswered) return null;
      throw error;
    },
  );
  if (!claim)
    return {
      goesOn: false,
      authority: unavailable("The shared budget execution claim was refused."),
    };
  const readings = readingFields(
    limitsOf(config.document).filter(({ id }) => ids.has(id)),
  );
  config.onClaim?.({ ...claim, readings });
  return { goesOn: true, authority };
}

function canStart(
  reply: z.infer<typeof response>,
  ids: Set<string>,
): reply is z.infer<typeof response> & { expires_at: string } {
  return (
    !reply.reason &&
    !!reply.expires_at &&
    Date.parse(reply.expires_at) > Date.now() &&
    reply.limits.every(({ state }) => state === "ok") &&
    [...ids].every((id) => reply.limits.some((limit) => limit.id === id))
  );
}

async function startLease(
  config: RemoteOptions & { policyDigest: string; agent?: string },
  key: string,
  deadline: string,
  send: typeof fetch,
): Promise<SharedBudgetClaim | null> {
  const claimId = randomUUID();
  const sentAt = Date.now();
  const sentTick = performance.now();
  const start = await budgetRequest(
    config,
    "start",
    {
      call_fingerprint: key,
      policy_digest: config.policyDigest,
      claim_id: claimId,
      agent: config.agent,
    },
    send,
  );
  if (!start.ok) throw new Error("Start failed");
  const ack = startReply.parse(await start.json());
  if (ack.claim_id !== claimId || !ack.expires_at || !ack.started_at)
    return null;

  const expiresAt = Math.min(Date.parse(deadline), Date.parse(ack.expires_at));
  const remaining = expiresAt - Date.parse(ack.started_at);
  return {
    key,
    policyDigest: config.policyDigest,
    expiresAt: Math.min(expiresAt, sentAt + remaining),
    expiresTick: sentTick + remaining,
  };
}

/**
 * Find the call's shared limits using the same descriptions and contract
 * values as the evaluator, including a shell call's file-read views. Make
 * bounded reservation and start requests before the decision takes the run lock.
 */
export async function hookBudgetAuthority(
  stdin: string,
  options: LocalHookOptions,
  config: RemoteOptions,
  send: typeof fetch = fetch,
): Promise<BudgetAuthority> {
  if (
    !limitsOf(options.document).some(({ across }) => across === "environment")
  )
    return "local";
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (event?.hook_event_name !== "PreToolUse") return "local";

  return authorityFor({ stdin, event, options }, config, send).catch(() =>
    unavailable("The control plane could not confirm the reservation."),
  );
}
