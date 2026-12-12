// Compiling a run limit that counts calls (engine level 12): its matcher,
// compiled by the rule compiler as a rule with the same fields would be.
// The rest of a run limit is compiled in compile-coordination.ts.
import type { z } from "zod";
import {
  CALLS_ENGINE_LEVEL,
  MAX_CALL_MATCHES,
  MAX_WAIT_SECONDS,
  callMatch,
  limitCount,
} from "./coordination-rules.ts";
import type { Compiling, RunLimitEntry } from "./compile-coordination.ts";
import type { RuleCompiler } from "./compile-runs.ts";

/** The fields a limit that counts calls says which calls by. */
const MATCH_FIELDS = [
  "tool",
  "operation",
  "resource",
  "command",
  "condition",
] as const;

/**
 * Which calls a limit that counts calls holds a slot for: its matcher,
 * compiled as a rule with the same fields would be (deny semantics, so a
 * missing parameter still counts the call); null for another limit, or
 * the first problem and where.
 */
export function callsOf(
  name: string,
  entry: RunLimitEntry,
  { levels, rules }: Compiling,
):
  | { matches: z.infer<typeof callMatch>[] }
  | { problem: [(string | number)[][], string] }
  | null {
  const set = MATCH_FIELDS.filter((field) => entry[field] !== undefined);
  if (entry.count !== "calls")
    return set.length
      ? {
          problem: [
            [[set[0]!]],
            `${set.join(", ")} say which calls a limit counts: set count: calls.`,
          ],
        }
      : null;
  if ((levels?.get(entry.file) ?? 0) < CALLS_ENGINE_LEVEL)
    return {
      problem: [
        [["count"]],
        `count: calls needs required_engine_version: ${CALLS_ENGINE_LEVEL} in this file, so older engines refuse it.`,
      ],
    };
  if (!set.length || !rules)
    return {
      problem: [
        [["count"]],
        "a limit that counts calls says which, with the fields a rule matches by: command, or tool, operation and resource (and condition).",
      ],
    };
  const asRule = {
    ...Object.fromEntries(set.map((field) => [field, entry[field]])),
    effect: "deny",
    file: entry.file,
    line: entry.line,
    column: entry.column,
    locate: entry.locate,
  } as Parameters<RuleCompiler["compile"]>[1];
  const problem = rules.compiler.problem(name, asRule);
  if (problem)
    return {
      problem: [
        problem.paths,
        problem.message.replace(/^Rule "[^"]*":? ?/, "its matcher: "),
      ],
    };
  const matches = rules.compiler
    .compile(name, asRule, rules.compiling)
    .map(({ output }) =>
      callMatch.parse({
        toolKey: output.toolKey,
        operationKey: output.operationKey,
        resource: output.resource,
        conditions: output.conditions,
      }),
    );
  if (!matches.length)
    return { problem: [[["count"]], "its matcher matches no call."] };
  if (matches.length > MAX_CALL_MATCHES)
    return {
      problem: [
        [["command"], ["resource"]],
        `its matcher expands to ${matches.length} matches; at most ${MAX_CALL_MATCHES}.`,
      ],
    };
  return { matches };
}

/**
 * `across: machine` is new in engine level 12, so an older engine must
 * refuse its file rather than count it somewhere else.
 */
export function machineProblem(
  entry: RunLimitEntry,
  { levels }: Pick<Compiling, "levels">,
): [(string | number)[][], string] | null {
  if (
    entry.across !== "machine" ||
    (levels?.get(entry.file) ?? 0) >= CALLS_ENGINE_LEVEL
  )
    return null;
  return [
    [["across"]],
    `across: machine needs required_engine_version: ${CALLS_ENGINE_LEVEL} in this file, so older engines refuse it.`,
  ];
}

/**
 * `wait` (engine level 12): whole seconds from 1 to the cap, on a limit the
 * hook counts on this machine and that denies; a warning never holds a call.
 */
export function waitProblem(
  entry: RunLimitEntry,
  { levels }: Pick<Compiling, "levels">,
): [(string | number)[][], string] | null {
  const { wait } = entry;
  if (wait === undefined) return null;
  const at = [["wait"]];
  if ((levels?.get(entry.file) ?? 0) < CALLS_ENGINE_LEVEL)
    return [
      at,
      `wait needs required_engine_version: ${CALLS_ENGINE_LEVEL} in this file, so older engines refuse it.`,
    ];
  if (!Number.isInteger(wait) || wait < 1 || wait > MAX_WAIT_SECONDS)
    return [
      at,
      `wait is a whole number of seconds from 1 to ${MAX_WAIT_SECONDS}: a hook can't hold a call longer.`,
    ];
  if (entry.mode === "warn")
    return [
      at,
      "a limit with mode: warn never holds a call, so it can't wait.",
    ];
  const across = entry.across ?? "project";
  if (
    across === "environment" ||
    (across === "project" && limitCount(entry) === "runs")
  )
    return [
      at,
      "wait is for a limit the hook counts on this machine (sessions, dispatches or calls across the project, or anything across the machine); the control plane doesn't hold a call.",
    ];
  return null;
}
