import { readAdopted, removedSince, sameEntry } from "./adopted.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { folderHost } from "../project/host.ts";
import {
  isNodrailHook,
  MCP_FILE,
  SETTINGS_FILE,
  SESSION_EVENTS,
  SETTLE_EVENTS,
  STEP_EVENTS,
  type DesiredSettings,
} from "./claude-code.ts";
import {
  localEnv,
  mergeUsage,
  setHelper,
  telemetryRefusal,
  usageOwned,
  type UsageOwned,
} from "./claude-usage-settings.ts";
import { mergeEntries } from "./settings-entries.ts";
import type { HostState } from "./state.ts";

/** A step in the plan, as plan.ts defines it. */
type Action = "create" | "update" | "keep" | "conflict";
type MergedStep = {
  step: { path: string; action: Action; why: string };
  value: Record<string, unknown> | null;
  /** Settings only: the usage telemetry entries that are nodrail's to undo. */
  usage?: UsageOwned | null;
};

/**
 * Claude Code's files that are shared with the person's own settings, with
 * nodrail's entries set and everything else kept: in settings.json, `agent`,
 * one PreToolUse hook found by its command, and the connections switched on;
 * in .mcp.json, the connections. An entry nodrail set before and no longer
 * needs is taken out; anyone else's stays.
 */
export function claudeSteps(
  root: string,
  ours: HostState["settings"] | undefined,
  want: DesiredSettings,
): MergedStep[] {
  const steps = [settingsStep(root, ours, want)];
  const before = ours?.mcpServers ?? [];
  if (Object.keys(want.mcpServers).length > 0 || before.length > 0)
    steps.push(mcpStep(root, before, want));
  return steps;
}

function settingsStep(
  root: string,
  ours: HostState["settings"] | undefined,
  want: DesiredSettings,
): MergedStep {
  const path = SETTINGS_FILE;
  const why = settingsWhy(want);
  const read = readJson(root, path);
  const refusal =
    typeof read === "string"
      ? read
      : settingsRefusal(read.current, ours, want, localEnv(root));
  if (refusal !== null || typeof read === "string")
    return conflict(path, `${why}; ${refusal}`);
  const { current } = read;
  const hooks = (current.hooks ?? {}) as Record<string, unknown>;
  const groups = Array.isArray(hooks.PreToolUse)
    ? (hooks.PreToolUse as unknown[])
    : [];
  const value: Record<string, unknown> = {
    ...current,
    hooks: ourHooks(hooks, groups, want),
  };
  setAgent(value, current, ours, want);
  const enabled = mergedNames(
    current.enabledMcpjsonServers,
    ours?.mcpServers ?? [],
    Object.keys(want.mcpServers),
  );
  if (enabled.length > 0 || current.enabledMcpjsonServers !== undefined)
    value.enabledMcpjsonServers = enabled;
  mergeEntries(
    value,
    "extraKnownMarketplaces",
    ours?.marketplaces ?? [],
    want.plugins.marketplaces,
  );
  mergeEntries(
    value,
    "enabledPlugins",
    ours?.plugins ?? [],
    want.plugins.enabled,
  );
  mergeUsage(value, ours, want.telemetry);
  return {
    ...step(path, why, read, value),
    usage: usageOwned(current, ours, want.telemetry),
  };
}

/**
 * A session starts as the entry only when the team names one; an agent
 * nodrail set before and no longer wants is taken out, anyone else's kept.
 */
function setAgent(
  value: Record<string, unknown>,
  current: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  want: DesiredSettings,
) {
  if (want.agent !== null) value.agent = want.agent;
  else if (ours?.agent !== undefined && current.agent === ours.agent)
    delete value.agent;
}

const settingsWhy = (want: DesiredSettings) =>
  `${want.agent !== null ? `start as ${want.agent}` : "no start agent"}; the policy hook${
    want.telemetry && Object.keys(want.telemetry.projectEnv).length > 0
      ? "; this project's name on its agent usage telemetry"
      : ""
  }`;

/** Settings' hooks with nodrail's set: the policy hook, session start, steps, settlement. */
function ourHooks(
  hooks: Record<string, unknown>,
  preToolUse: unknown[],
  want: DesiredSettings,
) {
  let all: Record<string, unknown> = {
    ...hooks,
    PreToolUse: [...withoutOurs(preToolUse), want.hook],
  };
  // The observation, and the policy hook once: the session heartbeat when
  // connected, else with telemetry budgets, the hook that tells a start of
  // a budget already used up.
  all = withOurs(all, "SessionStart", want.observe, want.session ?? want.start);
  for (const event of SESSION_EVENTS)
    if (event !== "SessionStart") all = withOurs(all, event, want.session);
  for (const event of STEP_EVENTS) all = withOurs(all, event, want.steps);
  for (const event of SETTLE_EVENTS) all = withOurs(all, event, want.settle);
  return all;
}

/** An event's hooks with nodrail's groups set, or taken out; dropped once empty. */
function withOurs(
  hooks: Record<string, unknown>,
  event: string,
  ...ours: unknown[]
): Record<string, unknown> {
  const had = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
  const groups = [...withoutOurs(had), ...ours.filter(Boolean)];
  const { [event]: _, ...rest } = hooks;
  return groups.length > 0 ? { ...rest, [event]: groups } : rest;
}

/** `.mcp.json`'s servers with nodrail's connections, everyone else's kept. */
function mcpStep(
  root: string,
  before: readonly string[],
  want: DesiredSettings,
): MergedStep {
  const path = MCP_FILE;
  const names = Object.keys(want.mcpServers);
  const why = names.length
    ? `the connections ${names.join(", ")}`
    : "connections no longer needed";
  const read = readJson(root, path);
  if (typeof read === "string") return conflict(path, `${why}; ${read}`);
  const { current } = read;
  const servers = {
    ...((current.mcpServers ?? {}) as Record<string, unknown>),
  };
  const adopted = readAdopted(root).mcpServers;
  for (const name of names)
    if (
      Object.hasOwn(servers, name) &&
      !before.includes(name) &&
      !(Object.hasOwn(adopted, name) && sameEntry(servers[name], adopted[name]))
    )
      return conflict(
        path,
        `${why}; a server named ${name} is there, not written by nodrail`,
      );
  // A server import took over and the person removed since: theirs.
  const removed = names.find(
    (name) =>
      Object.hasOwn(adopted, name) &&
      !Object.hasOwn(servers, name) &&
      !before.includes(name),
  );
  if (removed !== undefined)
    return conflict(path, `${why}; ${removedSince(`the server ${removed}`)}`);
  for (const name of before) delete servers[name];
  Object.assign(servers, want.mcpServers);
  return step(path, why, read, { ...current, mcpServers: servers });
}

/** A list with nodrail's names set: its earlier ones out, the new ones in. */
function mergedNames(
  current: unknown,
  before: readonly string[],
  now: string[],
) {
  const listed = Array.isArray(current)
    ? current.filter((name): name is string => typeof name === "string")
    : [];
  const kept = listed.filter(
    (name) => !before.includes(name) || now.includes(name),
  );
  return [...kept, ...now.filter((name) => !kept.includes(name))];
}

const conflict = (path: string, why: string): MergedStep => ({
  step: { path, action: "conflict", why },
  value: null,
});

function step(
  path: string,
  why: string,
  read: { disk: Buffer | null; current: Record<string, unknown> },
  value: Record<string, unknown>,
): MergedStep {
  const { disk, current } = read;
  const action: Action =
    disk === null
      ? "create"
      : JSON.stringify(value) === JSON.stringify(current)
        ? "keep"
        : "update";
  return { step: { path, action, why }, value };
}

/**
 * A JSON object as it is, or why nodrail can't edit it: a link, as in a
 * dotfiles setup, which writing would replace; or not a JSON object.
 */
function readJson(root: string, path: string) {
  if (folderHost(root).real(path) !== path)
    return "the path goes through a link";
  let disk: Buffer;
  try {
    disk = readFileSync(join(root, path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR")
      return { disk: null, current: {} as Record<string, unknown> };
    if (code === "EISDIR") return "it isn't a JSON object";
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(disk.toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("not an object");
    return { disk, current: parsed as Record<string, unknown> };
  } catch {
    return "it isn't a JSON object";
  }
}

/** Why settings that read fine still can't take nodrail's entries, or null. */
function settingsRefusal(
  current: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  want: DesiredSettings,
  local: Record<string, unknown>,
) {
  if (
    want.agent !== null &&
    current.agent !== undefined &&
    current.agent !== want.agent &&
    current.agent !== ours?.agent
  )
    return `agent is set to ${JSON.stringify(current.agent)}, not by nodrail`;
  if (current.disableAllHooks === true)
    return "disableAllHooks is on, so no hook would run";
  return telemetryRefusal(current, ours, want.telemetry, local);
}

const isOurs = (hook: unknown) =>
  typeof hook === "object" &&
  hook !== null &&
  isNodrailHook((hook as { command?: unknown }).command);

/**
 * The hook groups with nodrail's own hooks taken out, and a group left empty
 * by that dropped. Everyone else's hooks stay where they were.
 */
function withoutOurs(groups: unknown[]) {
  return groups.flatMap((group) => {
    const inner = (group as { hooks?: unknown }).hooks;
    if (!Array.isArray(inner) || !inner.some(isOurs)) return [group];
    const rest = inner.filter((hook) => !isOurs(hook));
    return rest.length > 0 ? [{ ...(group as object), hooks: rest }] : [];
  });
}

/**
 * Whether a shared file may hold entries nodrail set: what this host was
 * set up with says so, or the policy hook is there, as in a clone with
 * the applied settings committed.
 */
export function holdsOurs(
  path: string,
  text: string,
  ours: HostState["settings"] | undefined,
) {
  if (path === MCP_FILE) return (ours?.mcpServers ?? []).length > 0;
  if (ours !== undefined) return true;
  const { hooks } = JSON.parse(text) as { hooks?: unknown };
  return Object.values(hooks ?? {}).some(
    (groups) =>
      Array.isArray(groups) &&
      groups.some((group) => {
        const inner = (group as { hooks?: unknown } | null)?.hooks;
        return Array.isArray(inner) && inner.some(isOurs);
      }),
  );
}

/** A shared file with nodrail's entries out: rewritten, or removed if empty. */
export type UndoStep = {
  path: string;
  action: "update" | "remove" | "keep" | "conflict";
  why: string;
  value: Record<string, unknown> | null;
};

/**
 * Claude Code's shared files with every entry nodrail set taken out: the
 * agent it set, its hook, the connections and plugins it switched on, its
 * `.mcp.json` servers. Everyone else's stay. A file left with nothing in it
 * held only nodrail's entries, and is removed.
 */
export function claudeUndoSteps(
  root: string,
  ours: HostState["settings"] | undefined,
): UndoStep[] {
  const steps: UndoStep[] = [];
  const settings = undoIn(
    root,
    SETTINGS_FILE,
    "the agent, the policy hook and what nodrail switched on",
    (value) => {
      if (ours?.agent !== undefined && value.agent === ours.agent)
        delete value.agent;
      undoHooks(value);
      undoEnabled(value, ours);
      setHelper(value, ours, null);
    },
  );
  if (settings) steps.push(settings);
  const servers = ours?.mcpServers ?? [];
  if (servers.length > 0) {
    const mcp = undoIn(
      root,
      MCP_FILE,
      `the connections ${servers.join(", ")}`,
      (value) => {
        const kept = {
          ...((value.mcpServers ?? {}) as Record<string, unknown>),
        };
        // A server import took over goes back as it was.
        const adopted = readAdopted(root).mcpServers;
        for (const name of servers)
          if (Object.hasOwn(adopted, name)) kept[name] = adopted[name];
          else delete kept[name];
        if (Object.keys(kept).length > 0) value.mcpServers = kept;
        else delete value.mcpServers;
      },
    );
    if (mcp) steps.push(mcp);
  }
  return steps;
}

/** Settings' hooks with nodrail's out, and what that leaves empty. */
function undoHooks(value: Record<string, unknown>) {
  const hooks = value.hooks;
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks))
    return;
  const rest = { ...(hooks as Record<string, unknown>) };
  for (const event of [
    "PreToolUse",
    ...SESSION_EVENTS,
    ...STEP_EVENTS,
    ...SETTLE_EVENTS,
  ]) {
    const groups = Array.isArray(rest[event])
      ? withoutOurs(rest[event] as unknown[])
      : null;
    if (groups?.length === 0) delete rest[event];
    else if (groups) rest[event] = groups;
  }
  if (Object.keys(rest).length > 0) value.hooks = rest;
  else delete value.hooks;
}

/** The servers, marketplaces and plugins nodrail switched on, switched off. */
function undoEnabled(
  value: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
) {
  if (Array.isArray(value.enabledMcpjsonServers)) {
    const kept = mergedNames(
      value.enabledMcpjsonServers,
      ours?.mcpServers ?? [],
      [],
    );
    if (kept.length > 0) value.enabledMcpjsonServers = kept;
    else delete value.enabledMcpjsonServers;
  }
  for (const [key, names] of [
    ["extraKnownMarketplaces", ours?.marketplaces ?? []],
    ["enabledPlugins", ours?.plugins ?? []],
    ["env", ours?.env ?? []],
  ] as const) {
    mergeEntries(value, key, names, {});
    const left = value[key];
    if (
      left !== null &&
      typeof left === "object" &&
      Object.keys(left).length === 0
    )
      delete value[key];
  }
}

/** One shared file with `take` applied, or null when it isn't there. */
function undoIn(
  root: string,
  path: string,
  why: string,
  take: (value: Record<string, unknown>) => void,
): UndoStep | null {
  const read = readJson(root, path);
  if (typeof read === "string")
    return { path, action: "conflict", why: `${why}; ${read}`, value: null };
  if (read.disk === null) return null;
  const value = structuredClone(read.current);
  take(value);
  if (Object.keys(value).length === 0)
    return { path, action: "remove", why, value: null };
  return JSON.stringify(value) === JSON.stringify(read.current)
    ? { path, action: "keep", why: "nothing of nodrail's left", value: null }
    : { path, action: "update", why, value };
}
