// What the access check's answer lets a call do: bound elsewhere, stopped,
// held by a run limit, paused or admitted; and what a call does without one.
import { z } from "zod";
import {
  runLimitCounts,
  runLimitReason,
  runLimitScope,
  type RunLimit,
} from "./coordination-rules.ts";
import type { HookConnection } from "./hook-connection.ts";
import { reachRef, unansweredReasons, type Reach } from "./hook-unreachable.ts";
import { stopDenial, type HostDenial } from "./host-denial.ts";
import { pastLimit } from "./limit-on-access.ts";
import { combined, type RunLimitAnswer } from "./limit-values.ts";
import { stopRefusal } from "./run-stop.ts";
import type { AnswerAbout } from "./signed-answer.ts";
import { notCounted } from "./shared-calls.ts";
import { unansweredRunLimits } from "./unreachable-entries.ts";

/** A full run limit, as the access check answers it. */
const fullLimit = z.object({
  id: z.string(),
  max: z.number().int().positive(),
  active: z.number().int().nonnegative(),
  across: runLimitScope,
  per: z.string().optional(),
  count: z.enum(runLimitCounts).optional(),
  value: z.string().optional(),
  holder: z
    .object({
      run: z.string().nullable(),
      url: z
        .url({ protocol: /^https?$/ })
        .max(1000)
        .optional(),
      idle_seconds: z.number().nonnegative(),
      expires_in_seconds: z.number().nonnegative(),
    })
    .optional(),
  missing_value: z.boolean().optional(),
  /** When a place frees at the latest: the end of a lease nothing renews. */
  retry_after: z
    .object({
      seconds: z.number().nonnegative(),
      calls: z.number().int().positive().optional(),
      lease: z.boolean().optional(),
    })
    .optional(),
});

export const accessReply = z.object({
  agent: z.string().min(1),
  paused: z.boolean(),
  admission_id: z.string().optional(),
  paused_agents: z.array(z.string()).optional(),
  reason: z.string().optional(),
  workspace: z.string(),
  environment: z.string(),
  project_id: z.uuid().nullable(),
  /** The run named by `run`, when a person or a loop guard stopped it. */
  run_stopped: z
    .object({
      at: z.string(),
      reason: z.string().min(1),
      by: z.enum(["person", "guard"]),
      guard: z.string().optional(),
    })
    .nullable()
    .optional(),
  run_limit: fullLimit.nullable().optional(),
  /** A full run limit with `mode: warn`: the call goes ahead, told so. */
  run_limit_warning: fullLimit.nullable().optional(),
  /** With `calls`, unless refused: the limits named there it decided. */
  calls_counted: z.array(z.string()).optional(),
  /** With `signed=1`: the same word on the run and agent, signed. */
  signed: z.string().optional(),
});
export type AccessReply = z.infer<typeof accessReply>;

export const unavailable =
  "Nodrail: fresh agent access status is unavailable, so this connected call is blocked. Restore connectivity to the control plane.";

/** The limits a call is asked to be counted under, and what the hook says itself. */
export type Asked = { limits: RunLimit[]; answer: RunLimitAnswer };

/**
 * A call the control plane didn't answer: blocked, unless the policy marks
 * entries `unreachable: allow`, the run and agent were said to be neither
 * stopped nor paused within the grace, and every run limit that can deny
 * goes ahead unanswered. Its agent is then the one the hook names.
 */
export function unanswered(
  reach: Reach | null,
  {
    agent,
    run,
    calls,
    about,
  }: { agent?: string; run?: string; calls: Asked; about?: AnswerAbout },
) {
  // A call in no run leaves no record of going ahead: it never does.
  if (!reach || !agent || !run) return { accessRefusal: unavailable };
  const standing = reach.standing(reachRef(run, agent), about);
  if (standing !== "clear")
    return {
      accessRefusal:
        standing === "apart"
          ? unansweredReasons.clocksApart
          : unansweredReasons.unconfirmed,
    };
  // What this machine refuses itself, it refuses without an answer too.
  if (calls.answer.refusal) return refusedHere(calls.answer);
  const limits = unansweredRunLimits(
    reach.document,
    calls.limits.map(({ id }) => id),
  );
  if (limits.holding)
    return { accessRefusal: unansweredReasons.runLimit(limits.holding) };
  return { caller: agent, unanswered: limits.allowed };
}

/** A run limit's refusal the hook makes itself. */
const refusedHere = ({ refusal, denial }: RunLimitAnswer) => ({
  accessRefusal: refusal!,
  ...(denial ? { accessDenial: denial } : {}),
});

/** What run limits that only warn say, as the call goes ahead. */
function warningOf(access: AccessReply, here: RunLimitAnswer) {
  const full = access.run_limit_warning
    ? runLimitReason({
        ...access.run_limit_warning,
        mode: "warn",
        connected: true,
      })
    : undefined;
  const said = [full, here.warning].filter(Boolean).join("\n");
  return said ? { accessWarning: said } : {};
}

/** The run limit the control plane found full for the call, and how it says so. */
function fullRunLimit({ run_limit: full }: AccessReply, waited?: number) {
  if (!full) return null;
  const { id, active, max } = full;
  return {
    refusal: runLimitReason({
      ...full,
      connected: true,
      ...(waited === undefined ? {} : { waited_seconds: waited }),
    }),
    denial: { kind: "run_limit", id, active, max } as HostDenial,
  };
}

/**
 * Why the call is refused, if it is: a full run limit first, then a pause,
 * then a run limit that can't count it, or is full on this machine (`here`).
 * Watched, a limit holds nothing back, and a pause, which a person decided,
 * still does.
 */
function refusalOf(
  access: AccessReply,
  { watch, waited }: { watch: boolean; waited?: number },
  here: RunLimitAnswer,
) {
  const full = fullRunLimit(access, waited);
  if (full && !watch)
    return { accessRefusal: full.refusal, accessDenial: full.denial };
  if (!access.paused) {
    const refusal = full?.refusal ?? here.refusal;
    if (!refusal) return {};
    if (!watch) return refusedHere(here);
    return { watchedDenial: pastLimit(refusal, full?.denial ?? here.denial) };
  }
  return {
    pausedAgents: access.paused_agents?.length
      ? access.paused_agents
      : [access.agent],
    accessRefusal: `Nodrail: ${access.reason ?? `access for ${access.agent} is paused.`}`,
  };
}

/** What the reply lets the call do: bound elsewhere, stopped, limited, paused or admitted. */
export function accessResult(
  access: AccessReply,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    run,
    watch,
    calls,
    waited,
  }: {
    call: string;
    run: string | null;
    watch: boolean;
    calls: Asked;
    /** How many seconds the call waited for the limit that refuses it. */
    waited?: number;
  },
) {
  if (
    access.workspace !== settings.workspace ||
    access.environment !== settings.environment ||
    (access.project_id !== null && access.project_id !== settings.project_id)
  )
    return {
      accessRefusal:
        "Nodrail: this credential belongs to a different project or environment. Run nodrail apply.",
    };
  // The control plane's proof that it answered this call, so the denial is
  // recorded in its run, whatever refused it.
  const admission = access.admission_id
    ? { admission: { id: access.admission_id, call } }
    : {};
  // A stopped run is refused first, before a run limit or a paused agent.
  if (access.run_stopped && run)
    return {
      caller: access.agent,
      ...admission,
      accessRefusal: stopRefusal(run, access.run_stopped),
      accessDenial: stopDenial(access.run_stopped),
    };
  // Refused for another reason, nothing was counted, and nothing needs be.
  const here =
    access.run_limit || access.paused
      ? calls.answer
      : combined([
          calls.answer,
          notCounted(calls.limits, access.calls_counted),
        ]);
  return {
    caller: access.agent,
    ...admission,
    ...warningOf(access, here),
    ...refusalOf(access, { watch, waited }, here),
  };
}
