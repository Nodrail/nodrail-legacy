import { z } from "zod";
import { checkToken } from "./activity-query";
import { lateHostReport } from "./activity";
import { idempotencyKey, policyDigest, submitActionInput } from "./runtime";

/**
 * `POST /runtime/decisions`: calls the hook decided on its host with the
 * engine, for Cloud to record where its own decisions are. Cloud
 * never decides them again: no rule is evaluated, no permit issued and no
 * budget reserved for them. A host only allows or denies.
 */

/** Most decisions one request may carry; the body stays under 64 KB too. */
export const MAX_HOST_DECISIONS = 100;
export const MAX_HOST_REASON = 1000;

/** What the host told the agent's runtime. */
export const hostVerdict = z.enum(["allow", "deny", "would_deny"]);
export type HostVerdict = z.infer<typeof hostVerdict>;

/** The verdict as a row's `initial_evaluation`, as for Cloud's own rows. */
export const evaluationOfVerdict = {
  allow: "ready",
  deny: "denied",
  would_deny: "ready",
} as const satisfies Record<HostVerdict, string>;

const denialId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const runCount = z.number().int().min(0).max(1_000_000);

/**
 * What denied a call the host decided, when it wasn't a plain rule: the
 * kind and its id, with counts and states only, never the call's values.
 * Sent even when the project sends no call arguments.
 */
export const hostDenial = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("run_stopped"),
      by: z.enum(["person", "guard"]),
      guard: denialId.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("run_limit"),
      id: denialId,
      active: runCount,
      max: runCount,
    })
    .strict(),
  z
    .object({
      kind: z.enum([
        "path_lock",
        "telemetry_budget",
        "guard",
        "gate",
        "budget",
      ]),
      id: denialId,
    })
    .strict(),
  z.object({ kind: z.literal("no_rule") }).strict(),
]);
export type HostDenial = z.infer<typeof hostDenial>;

const HALF = /\p{Surrogate}/u;

/** No half of a character pair anywhere: such text has no digest, and no row. */
function wholeText(value: unknown) {
  let whole = true;
  JSON.stringify(value, (key, each: unknown) => {
    if (HALF.test(key) || (typeof each === "string" && HALF.test(each)))
      whole = false;
    return each;
  });
  return whole;
}

/**
 * One decision: the call as the hook described it (the same descriptor,
 * redaction and size limits as a submitted action), what it decided, the
 * rule that matched and why, when, with which policy file, and in which
 * run. `idempotency_key` is deterministic on the host, so a retry is the
 * same row.
 */
export const hostDecisionInput = submitActionInput
  .extend({
    idempotency_key: idempotencyKey,
    verdict: hostVerdict,
    admission_id: z
      .string()
      .regex(/^(?:[A-Za-z0-9_-]{1,32}\.[1-9][0-9]{0,11}\.)?[A-Za-z0-9_-]{43}$/)
      .optional(),
    check_token: checkToken.optional(),
    paused_agents: z
      .array(z.string().min(1).max(128))
      .min(1)
      .max(201)
      .optional(),
    rule: z
      .object({
        id: z.string().min(1).max(128),
        name: z.string().min(1).max(200).optional(),
      })
      .strict()
      .nullable()
      .optional(),
    reason: z.string().max(MAX_HOST_REASON).optional(),
    denial: hostDenial.optional(),
    /**
     * False when the hook refused the call before recording it in its run's
     * ledger (an access refusal: a paused agent, a stopped run, a full run
     * limit, a held path lock, an unknown run or standing, an unreachable
     * control plane): no run ledger has it. Absent from older hooks.
     */
    recorded: z.literal(false).optional(),
    decided_at: z.iso.datetime({ offset: true }),
    policy_digest: policyDigest.nullable(),
  })
  .strict()
  .refine(wholeText)
  .refine(({ verdict, paused_agents }) => !paused_agents || verdict === "deny")
  .refine(({ verdict, denial }) => !denial || verdict === "deny")
  .refine(
    ({ verdict, recorded }) => recorded === undefined || verdict === "deny",
  );
export type HostDecisionInput = z.infer<typeof hostDecisionInput>;

/** Each item is read on its own, so one bad item never refuses the rest. */
export const hostDecisionsInput = z
  .object({
    decisions: z.array(z.unknown()).min(1).max(MAX_HOST_DECISIONS),
  })
  .strict();

/** Each item's answer, in order: its row, or why it wasn't recorded. */
export const hostDecisionsResult = z.object({
  results: z.array(
    z.union([
      z.object({
        key: z.string(),
        action_id: z.uuid(),
        status: z.literal(lateHostReport).optional(),
      }),
      z.object({
        key: z.string().nullable(),
        error: z.object({ code: z.string(), message: z.string().optional() }),
      }),
    ]),
  ),
});

export type HostDecisionsDto = z.infer<typeof hostDecisionsResult>;
export type HostDecisionResult = HostDecisionsDto["results"][number];
