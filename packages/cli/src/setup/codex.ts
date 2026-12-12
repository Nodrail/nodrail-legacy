import {
  launcher,
  launcherTail,
  launchShell,
  shellArg as quoted,
} from "./launcher.ts";
import { connectRead } from "./connect.ts";
import { evidenceRead } from "./accountable.ts";
import {
  isObserveHook,
  observeCommand,
  usesDispatchLimits,
  usesLimits,
  usesRuns,
} from "./claude-code.ts";
import { realpathSync } from "node:fs";
import { codexMarketplace, codexPluginLines } from "./plugins.ts";
import { join } from "node:path";
import {
  usesHostRunConnection,
  type ProjectSetup,
  type SetupAgent,
} from "@nodrail/sdk/yaml";
import type { Env } from "../config.ts";
import type { CompiledContracts } from "../contracts/engine.ts";
import {
  CONNECTIONS_FILE,
  envNames,
  hookReads,
  runnerArgs,
} from "./connections.ts";
import { remoteTable } from "./host-run.ts";
import { tomlString } from "./toml.ts";
import type { Activation } from "./status.ts";
import { hooksIn, json } from "./hook-settings.ts";
import { askServer } from "./json-lines.ts";
import {
  byPath,
  EFFECTIVE_FILE,
  PROTECT_LIST,
  teamFiles,
  type DesiredFile,
} from "./team-files.ts";

export const CODEX_CONFIG = ".codex/config.toml";
export const CODEX_HOOKS = ".codex/hooks.json";
/** The Codex the setup was verified with: hooks, hooks.json, agent files. */
export const MIN_CODEX = "0.169.0";

/** What a hook that can't run answers, so Codex blocks instead of going on. */
const DENY = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      "Nodrail: the policy hook could not run. Check that nodrail is installed, then run nodrail plan.",
  },
});

/**
 * Codex's hook command. Codex runs hooks in the session's folder and lets a
 * call through when a hook fails, whatever its exit code; only a deny
 * answer blocks. So the policy is named by its full path; a tool call's
 * command adds the deny for when nodrail can't run at all.
 */
function codexCommand(
  root: string,
  entry: string | null,
  setup: Pick<ProjectSetup, "connections" | "telemetry"> &
    Partial<Pick<ProjectSetup, "plugins" | "connect">> = {
    connections: [],
    telemetry: null,
  },
  /** The effective policy, whose evidence requirements may ask Cloud. */
  policyText: { effective: string; env?: Env } = { effective: "" },
) {
  const real = realpathSync(root);
  const policy = join(real, EFFECTIVE_FILE);
  const list = join(real, PROTECT_LIST);
  const path = (file: string) => quoted(join(real, file));
  const reads = hookReads(setup as ProjectSetup, path);
  const evidence = setup.connect
    ? connectRead(setup, path)
    : evidenceRead({ root, ...policyText }, path);
  return `${launchShell} policy hook ${quoted(policy)} --protect-list ${quoted(list)}${reads}${evidence} --host codex${entry !== null ? ` --agent ${entry}` : ""}`;
}

/**
 * Codex's hook command for a tool call: when nodrail can't run at all, the
 * shell answers deny in its place.
 */
export const codexHookCommand = (...args: Parameters<typeof codexCommand>) =>
  `${codexCommand(...args)} || printf '%s' ${quoted(DENY)}`;

/**
 * Codex's hook command for a subagent starting and stopping: the same hook
 * without the deny, which isn't an answer Codex reads there. A step that
 * can't be recorded has no receipt, so a gate waiting for it stays shut.
 */
export const codexStepCommand = codexCommand;

/**
 * What Codex needs to run the team: the entry agent's instructions in the
 * project's config, an agent file for each other member, the skills, the
 * effective policy, and the policy hook in `.codex/hooks.json`. Codex runs
 * none of the project's config or hooks until the person trusts the folder
 * and the hook; nodrail never does that for them (see `codexActivation`).
 */
export function codexSetup(input: {
  root: string;
  setup: ProjectSetup;
  effective: string;
  inputs: string[];
  contracts?: CompiledContracts | null;
  /** Where the hook asks Cloud about evidence (NODRAIL_URL). */
  env?: Env;
}) {
  const { root } = input;
  const parts = teamFiles({
    ...input,
    skillsFolder: ".agents/skills",
  });
  const { team } = parts;
  const files: DesiredFile[] = [
    ...parts.files,
    ...codexMarketplace(input.setup),
  ];
  const problems = [...parts.problems];
  if (process.platform === "win32")
    problems.push("Setting up Codex on Windows isn't supported yet.");
  const entry =
    parts.members.find((agent) => agent.name === team.entry) ?? null;
  files.push({
    path: CODEX_CONFIG,
    content: Buffer.from(
      configFile(
        root,
        entry && { agent: entry, body: parts.body(entry) },
        input.setup,
      ),
    ),
    why: entry ? `start as ${entry.name}; agents on` : "agents on",
  });
  for (const agent of parts.members)
    if (agent.name !== team.entry)
      files.push({
        path: `.codex/agents/${agent.name}.toml`,
        content: Buffer.from(agentFile(agent, team.name, parts.body(agent))),
        why: `agent ${agent.name}`,
      });
  files.push({
    path: CODEX_HOOKS,
    content: Buffer.from(hooksFile(root, team.entry, input.setup, input)),
    why: "the policy hook",
  });
  return {
    files: files.sort(byPath),
    problems,
    skipped: parts.skipped,
    entry: team.entry,
  };
}

/**
 * `.codex/hooks.json`: the policy hook, the observation at session start,
 * with numeric budgets the same hook on PostToolUse to settle them, and
 * with gates, budgets or receipt contracts the same hook on SubagentStart,
 * UserPromptSubmit and SubagentStop to record the run's steps and turns.
 * Codex has no PostToolUseFailure. A command that exits non-zero sends
 * PostToolUse, which doesn't say it failed, so a `failures` loop guard never
 * trips there and a guards-only policy needs no PostToolUse hook. A call
 * rejected, interrupted or never started sends nothing: its reservation
 * stays unknown, and counted, until the person reconciles it.
 */
function hooksFile(
  root: string,
  entry: string | null,
  setup: ProjectSetup,
  policy: { effective: string; env?: Env },
) {
  const command = (line: string) => [{ type: "command", command: line }];
  const hook = codexHookCommand(root, entry, setup, policy);
  const cloud = setup.connect?.decide === "cloud";
  const step = command(codexStepCommand(root, entry, setup, policy));
  const hooks = {
    PreToolUse: [{ matcher: ".*", hooks: command(hook) }],
    // A call's outcome settles budgets and gives a counted call's place back.
    ...(cloud ||
    usesLimits(policy.effective) ||
    usesDispatchLimits(policy.effective)
      ? { PostToolUse: [{ matcher: ".*", hooks: command(hook) }] }
      : {}),
    // A child spawn_agent started, starting and ending each turn: the steps
    // whose receipts gates wait for. A child's own prompt starts a later
    // turn; the root's is a heartbeat, never refused.
    ...(cloud || usesRuns(policy.effective)
      ? {
          SubagentStart: [{ hooks: step }],
          UserPromptSubmit: [{ hooks: step }],
          SubagentStop: [{ hooks: step }],
        }
      : {}),
    // Codex asks the person to trust it once, in /hooks.
    ...(setup.observe.sessionStart
      ? {
          SessionStart: [
            {
              hooks: command(observeCommand(quoted(realpathSync(root)), setup)),
            },
          ],
        }
      : {}),
  };
  return `${JSON.stringify({ hooks }, null, 2)}\n`;
}

const header = (from: string) =>
  `# Written by nodrail apply from ${from}. Change that file, not this one.\n`;

/**
 * The project's Codex config: the session is the entry agent, when the team
 * names one, and each connection is an MCP server nodrail starts, with the
 * names of its fromEnv secrets passed through, never their values.
 */
function configFile(
  root: string,
  entry: { agent: SetupAgent; body: string } | null,
  setup: ProjectSetup,
) {
  const lines = entry
    ? [
        header(entry.agent.file).trimEnd(),
        `developer_instructions = ${tomlString(entry.body)}`,
        ...hostLimits(entry.agent),
      ]
    : [header("nodrail.yaml").trimEnd()];
  lines.push("", "[agents]", "enabled = true");
  const file = join(realpathSync(root), CONNECTIONS_FILE);
  for (const { name, spec } of setup.connections) {
    if (usesHostRunConnection(spec)) {
      lines.push("", `[mcp_servers.${tomlString(name)}]`, ...remoteTable(spec));
      continue;
    }
    lines.push(
      "",
      `[mcp_servers.${tomlString(name)}]`,
      `command = ${tomlString(launcher.command)}`,
      `args = ${JSON.stringify([...launcher.args, ...runnerArgs(file, name)])}`,
    );
    if (envNames(spec).length > 0)
      lines.push(`env_vars = ${JSON.stringify(envNames(spec))}`);
  }
  lines.push(...codexPluginLines(root, setup));
  return `${lines.join("\n")}\n`;
}

function agentFile(agent: SetupAgent, team: string, body: string) {
  const lines = [
    header(agent.file).trimEnd(),
    `name = ${tomlString(agent.name)}`,
    `description = ${tomlString(agent.description ?? `The ${agent.name} agent of team ${team}.`)}`,
    `developer_instructions = ${tomlString(body)}`,
  ];
  lines.push(...hostLimits(agent));
  return `${lines.join("\n")}\n`;
}

/**
 * A model only Claude Code runs: one of its aliases, or a name it gives a
 * Claude model (`claude-…`). Codex can't start an agent on one, so its
 * files leave it out; a provider's name for a model, such as
 * `anthropic/claude-…`, is Codex's to resolve and is kept.
 */
const CLAUDE_MODEL =
  /^(?:(?:default|inherit|sonnet|opus|haiku|opusplan)(?:\[1m\])?$|claude-)/i;

/** The agent's model as Codex can run it: none for Claude Code's. */
export const codexModel = (agent: Pick<SetupAgent, "model">) =>
  agent.model && !CLAUDE_MODEL.test(agent.model) ? agent.model : null;

/**
 * The agent's model and effort, as Codex config keys. Codex names the same
 * effort levels (`model_reasoning_effort`); the model decides which it takes.
 */
function hostLimits(agent: SetupAgent) {
  const lines: string[] = [];
  const model = codexModel(agent);
  if (model) lines.push(`model = ${tomlString(model)}`);
  if (agent.effort)
    lines.push(`model_reasoning_effort = ${tomlString(agent.effort)}`);
  return lines;
}

/**
 * What an agent asks of the host that Codex can't do, for the plan: Codex
 * has no per-agent tool list, so its tools come from the session, and it
 * can't run a Claude Code model.
 */
export function codexLosses(agents: readonly SetupAgent[]) {
  return agents.flatMap((agent) => [
    ...(["tools", "disallowedTools"] as const)
      .filter((field) => agent[field] !== null)
      .map(
        (field) =>
          `Agent ${agent.name}: Codex can't limit an agent's tools, so ${field} isn't set there; the policy hook still judges every call.`,
      ),
    ...(agent.maxTurns !== null
      ? [
          `Agent ${agent.name}: Codex has no per-agent turn limit, so maxTurns isn't set there; the policy hook still judges every call.`,
        ]
      : []),
    ...(agent.model && !codexModel(agent)
      ? [
          `Agent ${agent.name}: model ${agent.model} is Claude Code's, so Codex isn't given it and starts the agent on its own default model.`,
        ]
      : []),
  ]);
}

/** Whether Codex runs nodrail's hook here, and if not, what to do. */

export type HookInfo = {
  source?: string;
  eventName?: string;
  command?: string;
  trustStatus?: string;
};

/**
 * Asks Codex itself, through its app server, which project hooks it would
 * run in this folder and whether each is trusted. It only reads: trust is
 * the person's to give, in Codex.
 */
export async function codexActivation(input: {
  root: string;
  codex: string;
  env: Env;
  entry: string | null;
  setup: Pick<ProjectSetup, "connections" | "telemetry"> &
    Partial<Pick<ProjectSetup, "plugins" | "connect">>;
  /** The effective policy apply wrote, for the hook's `--evidence`. */
  effective?: string;
}): Promise<Activation> {
  const command = codexHookCommand(input.root, input.entry, input.setup, {
    effective: input.effective ?? "",
    env: input.env,
  });
  const hooks = await codexHooks(input.codex, input.root, input.env);
  return typeof hooks === "string"
    ? { state: "unknown", detail: hooks }
    : hookActivation(hooks, command, codexStepHooks(input.root));
}

/** The hooks Codex would run here, from every source, or why it couldn't say. */
export async function codexHooks(
  codex: string,
  root: string,
  env: Env,
): Promise<HookInfo[] | string> {
  try {
    return await listHooks(codex, root, env);
  } catch (error) {
    return `couldn't ask Codex which hooks it runs: ${(error as Error).message}`;
  }
}

/** The events `.codex/hooks.json` records steps on, as Codex lists them. */
const STEP_EVENTS = {
  SubagentStart: "subagentStart",
  UserPromptSubmit: "userPromptSubmit",
  SubagentStop: "subagentStop",
};

/**
 * Every hook in `.codex/hooks.json` that is nodrail's, by event as the file
 * names it: the policy hook, on each event apply writes it for, and the
 * session-start observation. Status, activation and the step checks all
 * read nodrail's hooks from here.
 */
export function nodrailCodexHooks(root: string) {
  return hooksIn(json(join(root, CODEX_HOOKS))).filter(
    ({ command }) =>
      launcherTail(command).startsWith("policy hook ") ||
      isObserveHook(command),
  );
}

/** The step hooks `.codex/hooks.json` holds: each event and its command. */
export function codexStepHooks(root: string): StepHook[] {
  return nodrailCodexHooks(root).flatMap(({ event, command }) =>
    Object.hasOwn(STEP_EVENTS, event) && !isObserveHook(command)
      ? [{ eventName: STEP_EVENTS[event as keyof typeof STEP_EVENTS], command }]
      : [],
  );
}

export type StepHook = { eventName: string; command: string };

/** "a", "a and b", "a, b and c". */
const namesOf = (names: string[]) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * Whether Codex runs this hook command here, from what it listed, and the
 * step hooks `.codex/hooks.json` holds: each is trusted on its own, and
 * without them a gate that waits for a receipt never opens.
 */
export function hookActivation(
  hooks: HookInfo[],
  command: string,
  steps: readonly StepHook[] = [],
): Activation {
  const project = hooks.filter((hook) => hook.source === "project");
  const listed = (event: string, line: string) =>
    project.find((hook) => hook.eventName === event && hook.command === line);
  const ours = listed("preToolUse", command);
  if (ours?.trustStatus === "trusted") {
    const waiting = steps
      .filter(
        (step) =>
          listed(step.eventName, step.command)?.trustStatus !== "trusted",
      )
      .map((step) => step.eventName);
    if (waiting.length > 0)
      return {
        state: "inactive",
        detail: `Codex runs nodrail's policy hook here, so tool calls are judged, but not its ${namesOf(waiting)} ${waiting.length === 1 ? "hook" : "hooks"}: steps go unrecorded and a gate that waits for a receipt stays shut. Open codex here, run /hooks and trust ${waiting.length === 1 ? "it" : "them"}`,
      };
    return { state: "verified", detail: "Codex runs nodrail's hook here" };
  }
  if (ours)
    return {
      state: "inactive",
      detail: `nodrail's hook is ${ours.trustStatus ?? "not trusted"}. Open codex here, run /hooks and trust it`,
    };
  if (project.length === 0)
    return {
      state: "inactive",
      detail:
        "Codex doesn't load this folder's hooks until you trust the folder: open codex here and trust it, then run /hooks and trust nodrail's hook",
    };
  return {
    state: "inactive",
    detail: "Codex doesn't list nodrail's hook here yet; run nodrail apply",
  };
}

const TIMEOUT = 30_000;

/** `hooks/list` over the app server's JSON lines, then the server is stopped. */
function listHooks(codex: string, cwd: string, env: Env) {
  return askServer<HookInfo[]>({
    command: codex,
    args: ["app-server"],
    cwd,
    env,
    timeout: TIMEOUT,
    first: {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "nodrail", version: "0" } },
    },
    answer: (message, send, finish) => {
      if (message.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
      } else if (message.id === 2) {
        if (message.error)
          throw new Error(message.error.message ?? "hooks/list failed");
        const data = (message.result as { data?: { hooks?: HookInfo[] }[] })
          ?.data;
        finish((data ?? []).flatMap((entry) => entry.hooks ?? []));
      }
    },
  });
}
