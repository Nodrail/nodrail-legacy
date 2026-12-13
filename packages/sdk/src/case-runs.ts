// A run's history as a cases file writes it, short enough to read:
//
//   run:
//     - { started: dev }
//     - { finished: dev, verdict: done }
//     - { finished: qa, verdict: pass, usd: 0.5 }
//     - { action: dev }
//     - { action: main, command: git status }
//   step: dev        # the step taking the action, if any
//   keys: { issue: ENG-1 }   # the run's key values
//   history:         # earlier runs, for gates on saved queries
//     - { keys: { issue: ENG-1 }, ago: 2h, run: [{ finished: reviewer, verdict: ship }] }
import { z } from "zod";
import { KEY_NAME, KEY_VALUE } from "./keys.ts";
import type { HistoryReader } from "./query-requirement.ts";
import { queryRuns } from "./step-reducer.ts";
import { STEP_SINCE, sinceMs } from "./step-query.ts";
import { describeToolCall } from "./actions.ts";
import { isChange } from "./changes.ts";
import { agentName, type RunContext, type RunEvent } from "./runs.ts";

const AT = "2026-01-01T00:00:00.000Z";
const word = z.string().min(1).max(63);

const shortEvent = z.union([
  z.strictObject({ started: word }),
  z.strictObject({
    finished: word,
    verdict: z.string().nullable().optional(),
    findings: z.array(z.string()).optional(),
    tokens: z.number().nonnegative().optional(),
    usd: z.number().nonnegative().optional(),
  }),
  z.strictObject({ action: word, command: z.string().min(1).optional() }),
]);

type ShortEvent = z.infer<typeof shortEvent>;

/** An action is a change unless its command only looks around. */
function changes(command: string | undefined) {
  if (command === undefined) return true;
  const action = describeToolCall("Bash", { command });
  return action ? isChange(action) : true;
}

const caseKeys = z.record(
  z.string().regex(KEY_NAME),
  z.string().regex(KEY_VALUE),
);

export const caseRun = {
  run: z.array(shortEvent).max(1000).optional(),
  step: word.optional(),
  keys: caseKeys.optional(),
  /** Earlier runs, each finished `ago` before now. */
  history: z
    .array(
      z.strictObject({
        keys: caseKeys.optional(),
        ago: z
          .string()
          .regex(STEP_SINCE, "A time back such as 2h or 3d")
          .default("1m"),
        run: z.array(shortEvent).max(1000),
      }),
    )
    .max(200)
    .optional(),
};

type CaseHistory = NonNullable<
  z.output<z.ZodObject<typeof caseRun>>["history"]
>;

/**
 * Each step as a run records one: its dispatch first, without which a step
 * counts for no key (step-keys.ts). The case writes only the steps.
 */
const dispatched = (events: readonly RunEvent[]): RunEvent[] =>
  events.flatMap((event): RunEvent[] =>
    event.type === "step.started"
      ? [
          {
            type: "action",
            step: null,
            agent: "main",
            at: event.at,
            tool: "claude-code",
            operation: "agent",
            outcome: "allow",
          },
          event,
        ]
      : [event],
  );

/** The earlier runs as a reader of saved queries, as the hook's ledger would answer. */
export function caseHistory(
  history: CaseHistory | undefined,
  now: Date,
): HistoryReader {
  const runs = (history ?? []).map((item, index) => {
    const at = new Date(now.getTime() - sinceMs(item.ago)).toISOString();
    return {
      run: `history-${index + 1}`,
      events: dispatched(
        toRunContext(item.run, undefined, { keys: item.keys, at })!.events,
      ),
    };
  });
  return { answer: (query, at) => queryRuns(runs, query, { now: at }) };
}

/**
 * Each agent's steps are numbered in order, and an action belongs to the
 * agent's open step, or to its last one. A finish with no open step is a whole
 * step: it starts and finishes there.
 */
export function toRunContext(
  run: ShortEvent[] | undefined,
  step: string | undefined,
  { keys, at = AT }: { keys?: Record<string, string>; at?: string } = {},
): RunContext | null {
  if (!run && !step && !keys) return null;
  const pinned: RunEvent[] = Object.entries(keys ?? {}).map(
    ([name, value]) => ({
      type: "run.key",
      at,
      name,
      value,
      source: "case",
    }),
  );
  const open = new Map<string, string>();
  let count = 0;
  const events = (run ?? []).flatMap((item): RunEvent[] => {
    if ("started" in item) {
      const agent = agentName(item.started);
      const id = `${agent}-${++count}`;
      open.set(agent, id);
      return [{ type: "step.started", step: id, agent, at }];
    }
    if ("finished" in item) {
      const agent = agentName(item.finished);
      const openStep = open.get(agent);
      const id = openStep ?? `${agent}-${++count}`;
      open.delete(agent);
      const start: RunEvent[] = openStep
        ? []
        : [{ type: "step.started", step: id, agent, at }];
      return [
        ...start,
        {
          type: "step.finished",
          step: id,
          agent,
          at,
          verdict: item.verdict ? item.verdict.trim().toLowerCase() : null,
          findings: (item.findings ?? []).map((text) => text.toLowerCase()),
          usage: {
            ...(item.tokens === undefined ? {} : { tokens: item.tokens }),
            ...(item.usd === undefined ? {} : { usd: item.usd }),
          },
        },
      ];
    }
    const agent = agentName(item.action);
    return [
      {
        type: "action",
        step: open.get(agent) ?? null,
        agent,
        at,
        tool: "shell",
        operation: "command.run",
        outcome: "allow",
        change: changes(item.command),
      },
    ];
  });
  const current = step ? agentName(step) : null;
  return {
    run: "test",
    events: [...pinned, ...events],
    step: current
      ? { id: open.get(current) ?? `${current}-current`, agent: current }
      : null,
  };
}
