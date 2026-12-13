import { createHash } from "node:crypto";
import { homedir } from "node:os";
import {
  allowQuietly,
  deny,
  describeToolCall,
  nonEmptyText as text,
  reachesSecret,
  type HookResult,
  type ToolInput as Input,
} from "../actions.ts";
import { PACKAGE_VERSION } from "./version.ts";
import {
  callerCandidate,
  deferToAppliedHook,
  HANDBACK_TOOL,
} from "../hook-runs.ts";
import { asSent, callFolder, placeCall } from "../run-key.ts";
import { CLOUD_DEADLINE_MS } from "../hook-guard.ts";
import {
  decideThere,
  keysOf,
  placesOf,
  runOf,
  timedOut,
  type HookEvent,
  type Places,
} from "./hook-places.ts";
import { blockedText } from "./blocked-text.ts";
import { resolveConnection, type Environment } from "./connection.ts";
import { localReadTools } from "./setup.ts";
import { refusedReceipt, withNote } from "./receipt-answers.ts";
import { finishStep } from "./receipt-step.ts";
// Not ./index.ts: the hook bundles only the client, never the SDK.
import {
  NodrailClient,
  type Decision,
  type RunRef,
  type StepEvent,
} from "./client.ts";
import { isUnread, UNREAD_REFUSAL } from "../unread-line.ts";

export { describeToolCall, redact, type HookResult } from "../actions.ts";

export const HOOK_VERSION = PACKAGE_VERSION;

export type AgentKind = "claude-code" | "codex";

export type HookDeps = {
  /** The folder the host runs its hooks in: the session's. */
  cwd?: string;
  fetch?: typeof fetch;
  agent?: AgentKind;
  deadlineMs?: number;
};

function clientFrom(env: Environment, deps: HookDeps) {
  const { url, credential } = resolveConnection(env);
  if (!credential) return null;
  return new NodrailClient({
    url,
    credential,
    adapterVersion: `${deps.agent ?? "claude-code"}-hook/${HOOK_VERSION}`,
    fetch: deps.fetch,
  });
}

const readTools = new Set<string>(localReadTools);

/**
 * Reads are decided here, with no server: a read of a place credentials live
 * is denied, as the starter packs would, and anything else goes ahead quietly.
 * A read that can't be described is blocked.
 */
function checkReadLocally(name: string, event: HookEvent): HookResult {
  const input = event.tool_input;
  const action =
    typeof input === "object" && input !== null
      ? describeToolCall(name, input as Input, text(event.cwd))
      : null;
  if (!action)
    return deny("Nodrail: this read could not be described, so it is blocked.");
  if (reachesSecret(action.params))
    return deny(
      "Nodrail: this reads a place where credentials live, so it is blocked.",
    );
  return { exitCode: 0, stdout: "", stderr: "" };
}

/** The first to settle, or null once `ms` has passed. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<null>((done) => {
        timer = setTimeout(() => done(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Codex runs the tool if a hook times out, so this always answers first:
 * past the deadline the answer is a block, whatever happens meanwhile.
 */
async function decideInTime(
  ask: Promise<Decision | { refusal: string }>,
  deadlineMs: number,
): Promise<Decision | { refusal: string }> {
  return (await within(ask, deadlineMs)) ?? timedOut;
}

async function beforeTool(
  event: HookEvent,
  env: Environment,
  deps: HookDeps,
): Promise<HookResult> {
  const toolName = text(event.tool_name);
  if (toolName && readTools.has(toolName))
    return checkReadLocally(toolName, event);
  const client = clientFrom(env, deps);
  if (!client)
    return deny(
      blockedText({
        allowed: false,
        code: "NOT_CONFIGURED",
        reason: null,
        reference: null,
      }),
    );
  const name = text(event.tool_name);
  const key = text(event.tool_use_id);
  const input = event.tool_input;
  if (!name || !key || typeof input !== "object" || input === null)
    return deny(
      "Nodrail: this call could not be identified, so it is blocked.",
    );
  const descriptor = describeToolCall(
    name,
    input as Input,
    text(event.cwd),
    deps.agent,
  );
  if (!descriptor)
    return deny("Nodrail: this call could not be described, so it is blocked.");
  // A server from before this could take an unread line for a harmless one.
  if (isUnread(descriptor)) return deny(UNREAD_REFUSAL);
  let places: Places;
  try {
    places = placesOf(event, env);
  } catch (error) {
    // Without its run, a budget couldn't count this call: blocked instead.
    return deny(
      `Nodrail: ${(error as Error).message} So this action is blocked.`,
    );
  }
  const decision = await decideInTime(
    decideThere(places, { client, event, env, descriptor, key }),
    deps.deadlineMs ?? CLOUD_DEADLINE_MS,
  );
  // Staying silent hands back to the agent's own permissions: a Nodrail allow
  // can only ever narrow what the agent may do, never widen it.
  if ("refusal" in decision) return deny(decision.refusal);
  return decision.allowed ? allowQuietly : deny(blockedText(decision));
}

/** Codex has no failure event; a command's exit code is in its response. */
function toolFailed(event: HookEvent) {
  if (event.hook_event_name === "PostToolUseFailure") return true;
  const response = event.tool_response;
  if (typeof response !== "object" || response === null) return false;
  const { exit_code: exitCode } = response as { exit_code?: unknown };
  return typeof exitCode === "number" && exitCode !== 0;
}

/** Never affects the tool: it has already run. */
async function afterTool(
  event: HookEvent,
  env: Environment,
  deps: HookDeps,
): Promise<HookResult> {
  const client = clientFrom(env, deps);
  const key = text(event.tool_use_id);
  if (!client || !key) return allowQuietly;
  const failed = toolFailed(event);
  // Interrupted, the call may or may not have taken effect.
  const interrupted =
    event.hook_event_name === "PostToolUseFailure" &&
    event.is_interrupt === true;
  // A key it wasn't counted under in a second run isn't there: nothing to say.
  for (const each of keysOf(event, env, key))
    try {
      const action = await client.findByKey(each);
      await client.report(action.action_id, {
        key: each,
        agent: callerCandidate(event),
        outcome: interrupted ? "unknown" : failed ? "failure" : "success",
        permitId: action.permit_id,
        details: {
          ...(typeof event.duration_ms === "number"
            ? { duration_ms: event.duration_ms }
            : {}),
          ...(event.hook_event_name === "PostToolUseFailure"
            ? { interrupted: event.is_interrupt === true }
            : {}),
        },
      });
    } catch {
      // A report is optional; losing one must not disturb the agent.
    }
  return allowQuietly;
}

/**
 * A subagent starting or stopping is a step of the run. Recording never
 * blocks the agent: a step that wasn't recorded has no verdict, so a gate
 * that needs it stays closed.
 */
async function onStep(
  event: HookEvent,
  env: Environment,
  deps: HookDeps,
): Promise<HookResult> {
  const client = clientFrom(env, deps);
  let run: RunRef | undefined;
  try {
    run = runOf(asSent(event), env);
  } catch {
    // Unrecorded, the step has no verdict, and a gate that needs it stays closed.
    return allowQuietly;
  }
  const step = run?.step;
  if (!client || !run || !step) return allowQuietly;
  const body: StepEvent = {
    run: { key: run.key },
    step,
    agent: callerCandidate(event),
    event: "started",
  };
  if (event.hook_event_name !== "SubagentStop") {
    try {
      await client.step(body);
    } catch {
      // Without a record the step has no verdict; nothing else changes.
    }
    return allowQuietly;
  }
  const { note } = await finishStep(
    client,
    { ...body, event: "finished" },
    text(event.last_assistant_message) ?? "",
    whereOf(event, env),
  );
  return withNote(allowQuietly, note);
}

/**
 * Where a receipt is read: the event's folder, the hook's environment, and
 * whose contract copies, by a short hash of the Cloud and credential.
 */
const whereOf = (event: HookEvent, env: Environment) => {
  const { url, credential } = resolveConnection(env);
  return {
    cwd: callFolder(asSent(event)),
    env,
    cache: createHash("sha256")
      .update(`${url}\n${credential ?? ""}`)
      .digest("hex")
      .slice(0, 16),
  };
};

/**
 * A subagent handing back its report (Claude Code `auto` permission mode):
 * its stop event then carries no message, so the step finishes here, with
 * the receipt the hand-back carries. When Cloud refuses that receipt the
 * hand-back is denied with the reason, and the subagent resends; otherwise
 * the call is decided like any other. Cloud keeps a step's first finish, so
 * the stop that follows can't replace it.
 */
async function onHandback(
  event: HookEvent,
  env: Environment,
  deps: HookDeps,
): Promise<HookResult> {
  const started = Date.now();
  const client = clientFrom(env, deps);
  let note: string | null = null;
  let run: RunRef | undefined;
  try {
    run = runOf(asSent(event), env);
  } catch {
    run = undefined;
  }
  const step = run?.step;
  if (client && run && step) {
    const input = event.tool_input as { message?: unknown } | null;
    const message = typeof input?.message === "string" ? input.message : "";
    const finished = await finishStep(
      client,
      {
        run: { key: run.key },
        step,
        agent: callerCandidate(event),
        event: "finished",
      },
      message,
      whereOf(event, env),
    );
    const { answer } = finished;
    const refused = refusedReceipt(answer);
    if (refused)
      return deny(
        `Nodrail: your receipt can't be accepted: ${refused}. Hand back again with the same report, ending with a receipt that follows your contract.`,
      );
    note = finished.note;
  }
  // Recording took part of the hook's time: the decision gets what is left.
  const deadlineMs =
    (deps.deadlineMs ?? CLOUD_DEADLINE_MS) - (Date.now() - started);
  const decided = await beforeTool(event, env, {
    ...deps,
    deadlineMs: Math.max(0, deadlineMs),
  });
  return withNote(decided, note);
}

const notice = (message: string): HookResult => ({
  stdout: `${JSON.stringify({ systemMessage: message })}\n`,
  stderr: "",
  exitCode: 0,
});

/** The one moment to say setup is wrong, before anything gets blocked. */
async function onSessionStart(env: Environment, deps: HookDeps) {
  const client = clientFrom(env, deps);
  if (!client)
    return notice(
      "Nodrail is not connected, so governed actions will be blocked. Set NODRAIL_URL and NODRAIL_CREDENTIAL together, or save the Cloud credential to ~/.nodrail/credential.",
    );
  try {
    await client.heartbeat();
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHENTICATED")
      return notice(
        "Nodrail refused this credential, so governed actions will be blocked. Create a new one under Agents in Nodrail.",
      );
    // Otherwise the next governed call also counts as a check-in.
  }
  return allowQuietly;
}

function projectOwnsSession(
  event: HookEvent,
  env: Environment,
  agent?: AgentKind,
) {
  const session = text(event.session_id);
  const root = env.CLAUDE_PROJECT_DIR;
  if (
    !session ||
    !root ||
    agent === "codex" ||
    env.NODRAIL_REQUIRE_STANDALONE === "1"
  )
    return false;
  return deferToAppliedHook(homedir(), root, text(event.cwd) ?? process.cwd(), {
    id: session,
    starting:
      event.hook_event_name === "SessionStart" &&
      (event.source === "startup" || event.source === "resume"),
  });
}

function connectionFailure(event: HookEvent, error: string) {
  if (event.hook_event_name === "SessionStart")
    return notice(`Nodrail: ${error}`);
  if (event.hook_event_name === "PreToolUse") return deny(`Nodrail: ${error}`);
  return allowQuietly;
}

/** The event counted in the session's project, whatever folder the call runs in. */
function placed(event: HookEvent, env: Environment, deps: HookDeps) {
  const here = deps.cwd ?? process.cwd();
  return placeCall(
    event,
    {
      project: text(env.CLAUDE_PROJECT_DIR) ?? here,
      session: deps.agent === "codex" ? here : undefined,
    },
    env,
  );
}

export async function runHook(
  stdin: string,
  env: Environment,
  deps: HookDeps = {},
): Promise<HookResult> {
  let event: HookEvent;
  try {
    event = JSON.parse(stdin) as HookEvent;
  } catch {
    return deny(
      "Nodrail: the hook received an unreadable event, so this action is blocked.",
    );
  }
  if (projectOwnsSession(event, env, deps.agent)) return allowQuietly;
  event = placed(event, env, deps);
  const { error } = resolveConnection(env);
  if (error) return connectionFailure(event, error);
  switch (event.hook_event_name) {
    case "PreToolUse":
      return event.tool_name === HANDBACK_TOOL && text(event.agent_id)
        ? onHandback(event, env, deps)
        : beforeTool(event, env, deps);
    case "PostToolUse":
    case "PostToolUseFailure":
      return afterTool(event, env, deps);
    case "SessionStart":
      return onSessionStart(env, deps);
    case "SubagentStart":
    case "SubagentStop":
      return onStep(event, env, deps);
    default:
      return deny(
        "Nodrail: unsupported hook event, so this action is blocked.",
      );
  }
}
