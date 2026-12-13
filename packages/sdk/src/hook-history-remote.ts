// The saved queries a connected project's gates read: the control plane
// counts them, over the finished steps every machine of the project sent
// it. The hook names the pinned policy, the gate, the requirement and this
// run's value of its key, never a query, so it can't ask about anything the
// policy doesn't. No answer is kept, and this machine's ledger never stands
// in for one: without it the requirement is unmet, with the reason.
// Node only.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { RemoteConfig } from "./evidence-remote.ts";
import { currentKeys } from "./hook-keys.ts";
import { ask, Unanswered, type Reach } from "./hook-unreachable.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { isAccountable, keysOf } from "./policies.ts";
import { GATE_QUERY_FEATURE, STEP_KEYS_FEATURE } from "./protocol.ts";
import {
  bindQuery,
  countedAnswer,
  fetchedHistory,
  queriesRead,
  uncountedReasons,
  type HistoryReader,
  type QueryNeed,
  type Uncounted,
} from "./query-requirement.ts";
import { callPlaces, type Environment } from "./run-key.ts";
import type { RunEvent } from "./runs.ts";
import type { QueryAnswer, StepQuery } from "./step-query.ts";
import { BodyTimeout, timeLimit } from "./timed-body.ts";

/** With evidence, which is asked at the same time, inside the hook's deadline. */
export const QUERY_TIMEOUT_MS = 3_000;

/** The requirement an answer says it is of. */
const asked = z.strictObject({
  policy_digest: z.string(),
  gate: z.string(),
  requirement: z.number(),
  value: z.string().nullable(),
});

/**
 * `GET /api/v1/runtime/queries/status`, as the control plane answers it: a
 * count or a problem, never both.
 */
const reply = z.union([
  z.strictObject({
    asked,
    values: z.record(z.string(), z.number().nullable()),
    uncounted: z.number().int().min(0).optional(),
    unrecorded: z.number().int().min(0).optional(),
  }),
  z.strictObject({ asked, values: z.null(), problem: z.string() }),
]);

const refusal = z.object({
  error: z.object({
    code: z.string(),
    message: z.string().min(1).max(1000).optional(),
  }),
});

/** One requirement of the pinned policy, for this run's value of its key. */
type Asked = {
  gate: string;
  index: number;
  need: QueryNeed;
  value: string | null;
  /** The requirement's query, bound to the value. */
  query: StepQuery;
};

type Config = RemoteConfig & { policyDigest: string };

/** Why a refusal isn't an answer, in words for the agent. */
async function refused(
  response: Response,
  within: ReturnType<typeof timeLimit>,
) {
  const parsed = refusal.safeParse(
    // Refused whatever its body says: one that can't be read only says less.
    await within.json(response).catch(() => null),
  );
  if (response.status === 401 || response.status === 403)
    return "the control plane refused this machine's credential; run nodrail apply";
  // A server without the route answers 404 in its own words, not the API's.
  if (response.status === 404 && !parsed.success)
    return `this control plane doesn't count queries for gates (it doesn't list ${GATE_QUERY_FEATURE}); upgrade it`;
  if (response.status === 404)
    return "the control plane has no such requirement for this project's locked policy; run nodrail plan";
  return (
    parsed.data?.error.message ??
    `the control plane refused to count it (HTTP ${response.status})`
  );
}

/** The control plane's answer, or why there is none. Never throws. */
async function fetchAnswer(
  { gate, index, need, value }: Asked,
  config: Config,
  reach: Reach | null,
): Promise<QueryAnswer | string> {
  const of = { policy_digest: config.policyDigest, gate, requirement: index };
  const query = new URLSearchParams({
    ...of,
    requirement: String(index),
    workspace_revision: config.workspaceRevision,
    ...(value === null ? {} : { value }),
  });
  const within = timeLimit(config.timeoutMs ?? QUERY_TIMEOUT_MS);
  try {
    const response = await ask(
      reach,
      (signal) =>
        (config.fetch ?? fetch)(
          `${config.url}/api/v1/runtime/queries/status?${query}`,
          {
            headers: { authorization: `Bearer ${config.token}` },
            cache: "no-store",
            redirect: "error",
            signal,
          },
        ),
      { timeoutMs: within.left() },
    );
    if (!response.ok) return await refused(response, within);
    const answer = reply.parse(await within.json(response));
    if (!isDeepStrictEqual(answer.asked, { ...of, value }))
      return "the control plane answered another question; retry";
    if (answer.values === null)
      return (
        uncountedReasons[answer.problem as Uncounted] ??
        "the control plane couldn't count it"
      );
    // Without `step.keys` it counts a step for its run's value, whatever the
    // step was started under.
    const keyed = value !== null || Object.keys(need.read.keys ?? {}).length;
    if (keyed && answer.uncounted === undefined)
      return `this control plane doesn't count steps by their own key (it doesn't list ${STEP_KEYS_FEATURE}); upgrade it`;
    return countedAnswer(need.read, answer.values, answer);
  } catch (error) {
    if (error instanceof BodyTimeout)
      return new Unanswered("it timed out").message;
    return error instanceof Unanswered
      ? error.message
      : "the control plane's answer couldn't be read";
  }
}

/** The run's keys as its ledger will hold them once the call is judged. */
const pins = (keys: Record<string, string>, at: string): RunEvent[] =>
  Object.entries(keys).map(([name, value]) => ({
    type: "run.key",
    at,
    name,
    value,
    source: "hook",
  }));

/**
 * The requirements this call's gates read, each bound to the run's keys:
 * the call is judged once with a reader that only notes what it is asked,
 * so every view of the call (a command, and the file it reads) is covered.
 */
function askedBy(
  stdin: string,
  options: LocalHookOptions,
  env: Environment,
): Asked[] {
  const { document } = options;
  if (!isAccountable(document)) return [];
  const { work: place } = callPlaces(parseEvent(stdin) ?? {}, env, {
    pin: false,
  });
  // In no run, a query requirement is unmet whatever was counted.
  if (!place.run) return [];
  const keys = currentKeys(place.cwd, place.run, env, keysOf(document));
  const read = queriesRead((history) =>
    judgeToolCall(stdin, {
      ...options,
      observe: null,
      report: null,
      evidence: null,
      subject: null,
      run: {
        run: place.run!,
        step: null,
        events: pins(keys, options.now.toISOString()),
      },
      history,
    }),
  );
  return read.flatMap((query) => {
    const found = pinnedNeed(document.gates, query, keys);
    return found ? [found] : [];
  });
}

/** Where the pinned policy requires this query: the first gate that does. */
function pinnedNeed(
  gates: readonly { id: string; queries?: QueryNeed[] }[],
  query: StepQuery,
  keys: Record<string, string>,
): Asked | null {
  for (const gate of gates)
    for (const [index, need] of (gate.queries ?? []).entries()) {
      const value = need.per === null ? null : (keys[need.per] ?? null);
      if (isDeepStrictEqual(bindQuery(need, value), query))
        return { gate: gate.id, index, need, value, query };
    }
  return null;
}

const UNASKED = "the control plane wasn't asked about it; retry";

/**
 * The reader for one decision, with the control plane's answers already in:
 * asked before the decision, all at once, so deciding stays synchronous
 * under the run's lock. A query it wasn't asked is an error, so unmet.
 */
export async function remoteHistory(
  stdin: string,
  options: LocalHookOptions,
  input: { env: Environment; config: Config; reach: Reach | null },
): Promise<HistoryReader> {
  try {
    const asked = askedBy(stdin, options, input.env);
    return fetchedHistory(
      await Promise.all(
        asked.map(
          async (each) =>
            [
              each.query,
              await fetchAnswer(each, input.config, input.reach),
            ] as const,
        ),
      ),
      UNASKED,
    );
  } catch (error) {
    return fetchedHistory([], (error as Error).message);
  }
}
