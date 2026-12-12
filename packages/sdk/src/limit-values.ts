// What a run limit counts a call by, as the hook reads it: a declared
// key's value, or a dispatch's brief field; and how a limit says it can't
// count the call. Shared by the local count (hook-run-limit.ts) and the
// access check, which sends a brief field only as its digest.
import { createHash } from "node:crypto";
import {
  countedByServer,
  limitCount,
  limitPer,
  runLimitReason,
  type RunLimit,
} from "./coordination-rules.ts";
import { briefValueAt, groupFieldIn } from "./brief-group-field.ts";
import type { HostDenial } from "./host-denial.ts";
import {
  dispatchStart,
  type DispatchStart,
  type Uncounted,
} from "./host-dispatch.ts";
import { parseEvent } from "./local-hook.ts";
import { hasContracts, runLimitsOf, type PolicyDocument } from "./policies.ts";
import { readBrief } from "./shapes/brief.ts";

/** What run limits say of a call: it is refused, or it goes ahead warned. */
export type RunLimitAnswer = {
  refusal?: string;
  denial?: HostDenial;
  warning?: string;
  /** Private rollback handles carried into policy evaluation. */
  dispatchClaims?: string[];
};

/** A limit's refusal, or its warning when it only warns. */
export const said = (
  limit: RunLimit,
  reason: string,
  active = 0,
): RunLimitAnswer =>
  limit.mode === "warn"
    ? { warning: reason }
    : {
        refusal: reason,
        denial: { kind: "run_limit", id: limit.id, active, max: limit.max },
      };

/** A limit that can't count this call, said in its own words. */
export const cannot = (limit: RunLimit, why: string) =>
  said(
    limit,
    limit.mode === "warn"
      ? `Nodrail: warning: run limit ${limit.id} can't count this call: ${why}. This call goes ahead: the limit only warns.`
      : `Nodrail: run limit ${limit.id} can't count this call: ${why}, so it is blocked.`,
  );

/**
 * A dispatch a limit can't count: blocked, unless it only warns, as
 * `cannot` says; on a host that never reports a dispatch's end, warned
 * whatever its mode, so a limit a team keeps on another host for every
 * dispatch it counts there still lets this host work.
 */
export const cannotDispatch = (limit: RunLimit, start: Uncounted) =>
  start.host && limit.mode !== "warn"
    ? said(
        { ...limit, mode: "warn" },
        `Nodrail: warning: run limit ${limit.id} can't count this call: ${start.unsupported}. This call goes ahead: on this host the limit only warns.`,
      )
    : cannot(limit, start.unsupported);

/** The first refusal, else every warning, one per line. */
export function combined(answers: RunLimitAnswer[]): RunLimitAnswer {
  const refused = answers.find((answer) => answer.refusal);
  const dispatchClaims = [
    ...new Set(answers.flatMap((answer) => answer.dispatchClaims ?? [])),
  ];
  const claims = dispatchClaims.length ? { dispatchClaims } : {};
  if (refused) return { ...refused, ...claims };
  const warnings = answers.flatMap((answer) =>
    answer.warning ? [answer.warning] : [],
  );
  return {
    ...(warnings.length ? { warning: warnings.join("\n") } : {}),
    ...claims,
  };
}

/** A value a limit counts by, none to count, or why the call is refused. */
export type Valued =
  | { value: string; raw?: string | number | boolean }
  | { skip: true }
  | { answer: RunLimitAnswer };

/** No value for a limit's `per`: refused with `missing: deny`, else not counted. */
const missing = (limit: RunLimit, why?: string): Valued =>
  limit.missing !== "deny"
    ? { skip: true }
    : {
        answer: why
          ? cannot(limit, why)
          : said(
              limit,
              runLimitReason({ ...limit, active: 0, missing_value: true }),
            ),
      };

/**
 * A dispatch's value of a brief field: read from its validated brief as a
 * reported, unclassified scalar, as compile checked. A number is read as
 * its digits.
 */
function briefValue(
  document: PolicyDocument,
  limit: RunLimit,
  field: string,
  start: DispatchStart,
): Valued {
  const contract = hasContracts(document)
    ? document.briefs?.[start.agent]
    : undefined;
  if (!contract) return missing(limit, `${start.agent} has no declared brief`);
  const reading = readBrief(start.prompt, contract, start.agent);
  if (reading.state === "missing") return missing(limit);
  if (reading.state !== "valid")
    return {
      answer: cannot(
        limit,
        `it needs a valid ${start.agent} brief for ${field} (${reading.reason})`,
      ),
    };
  const declared = groupFieldIn(contract, field);
  if (declared === "undeclared")
    return missing(limit, `${start.agent}'s brief doesn't declare ${field}`);
  if (declared !== "scalar") return missing(limit);
  const value = briefValueAt(reading.value, field.split("."));
  if (value === undefined) return missing(limit);
  if (typeof value === "number" && Number.isFinite(value))
    return { value: String(value), raw: value };
  if (typeof value === "string" || typeof value === "boolean")
    return { value: String(value), raw: value };
  return { answer: cannot(limit, `${field} isn't a scalar in this brief`) };
}

/** What a limit counts this call by. */
export function valueOf(
  limit: RunLimit,
  input: {
    document: PolicyDocument;
    keys: Record<string, string>;
    start: DispatchStart | null;
  },
): Valued {
  const per = limitPer(limit);
  if (!per) return { value: "" };
  if (per.key !== undefined) {
    const value = input.keys[per.key];
    return value ? { value } : missing(limit);
  }
  return input.start
    ? briefValue(input.document, limit, per.brief, input.start)
    : { skip: true };
}

/**
 * What a dispatch's brief fields are as a control plane counts them: each
 * value's digest by `brief.<path>`, so no value leaves the machine; and
 * what the hook refuses before asking, as without one.
 */
export function dispatchValues(
  stdin: string,
  place: { document: PolicyDocument; host?: string },
) {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const limits = runLimitsOf(place.document).filter(
    (limit) => limitCount(limit) === "dispatches" && countedByServer(limit),
  );
  const start =
    event && limits.length ? dispatchStart(event, place.host) : null;
  const brief: Record<`brief.${string}`, string> = {};
  if (!start) return { dispatch: false, brief, answer: {} };
  if ("unsupported" in start)
    return {
      dispatch: false,
      brief,
      answer: combined(limits.map((limit) => cannotDispatch(limit, start))),
    };
  const answers: RunLimitAnswer[] = [];
  for (const limit of limits) {
    const field = limitPer(limit)?.brief;
    if (field === undefined) continue;
    const valued = briefValue(place.document, limit, field, start);
    if ("answer" in valued) answers.push(valued.answer);
    if ("value" in valued)
      brief[`brief.${field}`] = createHash("sha256")
        .update(valued.value, "utf8")
        .digest("hex");
  }
  return { dispatch: true, brief, answer: combined(answers) };
}
