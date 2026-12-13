// Telemetry budgets in the hook: where they stand, asked of the control
// plane before a session, a subagent or a call starts.
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { nonEmptyText } from "./actions.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import { parseEvent, type LocalHookOptions } from "./local-hook.ts";
import { telemetryBudgetsOf } from "./policies.ts";
import { runRef } from "./reporting-spans.ts";
import {
  callFolder,
  callRun,
  mayBeInTwoRuns,
  textAsSent,
  type Environment,
} from "./run-key.ts";
import { sessionRef } from "./session-ref.ts";
import { ask, Unanswered, type Reach } from "./hook-unreachable.ts";
import { holdingBudgets } from "./unreachable-entries.ts";
import {
  UNKNOWN_STANDING,
  leverModel,
  standingDenial,
  telemetryStanding,
  unconnectedReason,
  type TelemetryStanding,
} from "./telemetry-budget.ts";
import { readRegular } from "./regular-file.ts";

// Telemetry budgets (document version 5): the control plane counts them
// from the agents' own usage telemetry, so the hook asks where they stand
// before a session, a subagent or a call starts, and denies further work
// once one is used up. Telemetry is about a minute behind, so an answer is
// reused for STANDING_REUSE_MS per run, in this process's memory only.

/** How long one run's standing is reused by this hook process. */
export const STANDING_REUSE_MS = 10_000;
/** The standing request's deadline, like the access check's. */
const STANDING_TIMEOUT_MS = 3_000;

const answered = new Map<string, { at: number; reply: TelemetryStanding }>();

/** Forgets every standing this process was told (tests start afresh). */
export const forgetStandings = () => answered.clear();

/** Where the hook asks: a project connected to decide in the control plane. */
export type StandingTarget = Pick<RemoteConfig, "url" | "token" | "fetch">;

const STARTS = new Set(["PreToolUse", "SubagentStart", "SessionStart"]);

/** Whether the event starts a subagent: an Agent or Task call, or SubagentStart. */
function startsSubagent(event: Record<string, unknown>) {
  if (event.hook_event_name === "SubagentStart") return true;
  return (
    event.hook_event_name === "PreToolUse" &&
    SUBAGENT_TOOLS.has(nonEmptyText(event.tool_name) ?? "")
  );
}
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

/** A subagent type that can name a file in `.claude/agents`, and nothing else. */
const AGENT_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * The `model` of a subagent definition's frontmatter, read locally: the
 * project's `.claude/agents/<type>.md`, else the person's own in
 * `~/.claude/agents`, as Claude Code finds it.
 */
function frontmatterModel(root: string, home: string, type: string) {
  if (!AGENT_FILE.test(type)) return null;
  for (const folder of [root, home]) {
    const text = agentFile(join(folder, ".claude", "agents", `${type}.md`));
    if (text !== null) return modelOf(text);
  }
  return null;
}

function agentFile(path: string) {
  try {
    return readRegular(path);
  } catch {
    return null;
  }
}

function modelOf(text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  try {
    const front = parseYaml(match[1]!) as { model?: unknown } | null;
    return typeof front?.model === "string" ? front.model : null;
  } catch {
    return null;
  }
}

/**
 * The model a subagent being started declares: the Agent call's
 * `tool_input.model`, else the `model` frontmatter of its definition in
 * `.claude/agents/<subagent_type>.md` (the project's, else the person's in
 * their home folder). It may be an alias (`opus`), which the lever matching
 * resolves to its family. `inherit` or none matches no lever.
 */
export function declaredModel(
  event: Record<string, unknown>,
  env: Environment = process.env,
): string | null {
  if (!startsSubagent(event)) return null;
  const input =
    typeof event.tool_input === "object" && event.tool_input !== null
      ? (event.tool_input as Record<string, unknown>)
      : {};
  const type =
    nonEmptyText(input.subagent_type) ?? nonEmptyText(event.agent_type);
  const root = nonEmptyText(env.CLAUDE_PROJECT_DIR) ?? callFolder(event);
  const home = nonEmptyText(env.HOME) ?? homedir();
  const model =
    nonEmptyText(input.model) ??
    (type ? frontmatterModel(root, home, type) : null);
  return leverModel(model);
}

/**
 * Where the telemetry budgets stand for the run, by the run key's hash: the
 * key can name a repository and a branch, and a query string ends up in
 * access logs, so only `run_ref` is sent, as reports name the run.
 */
async function askStanding(
  target: StandingTarget,
  reach: Reach | null,
  query: {
    run_ref: string | null;
    session: string | null;
    model: string | null;
  },
): Promise<TelemetryStanding> {
  const key = `${query.run_ref ?? ""}\n${query.model ?? ""}`;
  const known = answered.get(key);
  if (known && Date.now() - known.at < STANDING_REUSE_MS) return known.reply;
  const params = new URLSearchParams(
    Object.entries(query).filter(
      (entry): entry is [string, string] => entry[1] !== null,
    ),
  );
  const response = await ask(
    reach,
    (signal) =>
      (target.fetch ?? fetch)(
        `${target.url}/api/v1/runtime/budgets/standing?${params}`,
        {
          headers: { authorization: `Bearer ${target.token}` },
          cache: "no-store",
          redirect: "error",
          signal,
        },
      ),
    { timeoutMs: STANDING_TIMEOUT_MS, counts: true },
  );
  if (!response.ok) throw new Error("Standing failed");
  const reply = telemetryStanding.parse(await response.json());
  answered.set(key, { at: Date.now(), reply });
  return reply;
}

/** The run and session the event belongs to, by their hashes. */
function placeOf(event: Record<string, unknown>, env: Environment) {
  const session = nonEmptyText(event.session_id);
  const run = session ? callRun(event, env, { pin: false }) : null;
  return {
    run_ref: run ? runRef(run) : null,
    session: session ? sessionRef(session) : null,
  };
}

/**
 * Why the work this event starts is denied by a telemetry budget, or null.
 * Asked only when the policy has telemetry budgets, on SessionStart,
 * SubagentStart and PreToolUse. Without a control plane to count them, every
 * call they cover is denied; when it can't say where they stand, too.
 */
export async function telemetryRefusal(
  stdin: string,
  options: Pick<LocalHookOptions, "document">,
  where: Where,
): Promise<string | null> {
  return (await telemetryDenial(stdin, options, where))?.reason ?? null;
}

/** Where standings are asked, and what goes ahead when none is answered. */
type Where = {
  target: StandingTarget | null;
  env?: Environment;
  /** With entries marked `unreachable: allow`: what goes ahead unanswered. */
  reach?: Reach | null;
  /** The telemetry budgets a call went ahead past, unanswered. */
  onUnanswered?: (ids: string[]) => void;
};

type Denial = { reason: string; budget: string | null } | null;

/**
 * The same refusal, with the budget that made it when one did: null when
 * the control plane couldn't say where they stand. Asked of the run the event
 * is counted in and, when it runs away from its project, of its run there.
 */
export async function telemetryDenial(
  stdin: string,
  options: Pick<LocalHookOptions, "document">,
  where: Where,
): Promise<Denial> {
  if (!telemetryBudgetsOf(options.document).length) return null;
  const denial = await denialAt(stdin, options, where);
  return denial ||
    !mayBeInTwoRuns(parseEvent(stdin) ?? {}, where.env ?? process.env)
    ? denial
    : denialAt(textAsSent(stdin), options, where);
}

async function denialAt(
  stdin: string,
  options: Pick<LocalHookOptions, "document">,
  { target, env = process.env, reach = null, onUnanswered }: Where,
): Promise<Denial> {
  const budgets = telemetryBudgetsOf(options.document);
  if (!budgets.length) return null;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (!event || !STARTS.has(String(event.hook_event_name))) return null;
  const first = budgets[0]!.id;
  if (!target) return { reason: unconnectedReason(first), budget: first };
  try {
    const model = declaredModel(event, env);
    const standing = await askStanding(target, reach, {
      ...placeOf(event, env),
      model,
    });
    return standingDenial(standing, { model });
  } catch (error) {
    // Unanswered, budgets that all go ahead without it let the work start.
    const ids = budgets.map(({ id }) => id);
    if (
      error instanceof Unanswered &&
      error.because !== "busy" &&
      reach &&
      !holdingBudgets(reach.document, ids).length
    ) {
      onUnanswered?.(ids);
      return null;
    }
    return { reason: UNKNOWN_STANDING, budget: null };
  }
}

/**
 * What a session or subagent start is told: neither can be refused, so a
 * budget already used up is said to the agent, and its calls are denied.
 */
export function startNotice(stdin: string, refusal: string | null) {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const name = event?.hook_event_name;
  if (!refusal || (name !== "SessionStart" && name !== "SubagentStart"))
    return null;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: name, additionalContext: refusal },
  });
}
