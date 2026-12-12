// `nodrail import --plugin <folder>`: a Claude Code plugin's agents, skills
// and MCP servers, read as the project's own would be. What a plugin brings
// that an Agent or a connection has no place for, such as its hooks and
// commands, is named, never dropped quietly.
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FoundSkill } from "./found.ts";
import type { Runtime } from "../setup/state.ts";
import { CliError } from "../io.ts";
import { jsonServers, type FoundAgent, type FoundServer } from "./hosts.ts";
import {
  realRoot,
  walk,
  within,
  type Roots,
  type Skipped,
  type SourceFile,
} from "./sources.ts";

/** What of an import's discovery a plugin is read with. */
export type PluginDiscovery = {
  readonly found: {
    agents: FoundAgent[];
    servers: FoundServer[];
    skills: FoundSkill[];
    unreadable: string[];
    notes: string[];
    pluginLosses: string[];
  };
  readonly skip: (skipped: Skipped) => void;
  kind(full: string, roots?: Roots): "file" | "folder" | null;
  source(full: string, roots: Roots): SourceFile;
  realIn(full: string): string | null;
  shown(full: string): string;
  agent(full: string, as: Runtime | null, roots?: Roots): void;
  skillsIn(folder: string, roots?: Roots): void;
  host(name: Runtime): void;
};

/** How a plugin's own files name its folder, wherever it is installed. */
const PLUGIN_ROOT = "${CLAUDE_PLUGIN_ROOT}";

/** The manifest fields that say what a plugin is, or where its parts are. */
const PLUGIN_META = new Set([
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "agents",
  "skills",
  "commands",
  "hooks",
  "mcpServers",
]);

type Manifest = Record<string, unknown>;

/** Where each part is when the manifest doesn't say. */
const PLACES = [
  "agents",
  "skills",
  "commands",
  "hooks/hooks.json",
  ".mcp.json",
] as const;
/** The fields that are only said, never a path. */
const SAID = new Set([
  "$schema",
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
]);
/** The fields that, written out in the manifest, hold commands, not paths. */
const INLINE = new Set(["hooks", "mcpServers", "lspServers"]);

/**
 * Every path a manifest can hold, whichever part it is for and also for one
 * nodrail doesn't know: a string, a list of them, one `source` each
 * (`commands`), or a group of parts (`experimental`).
 */
function manifestPaths(manifest: Manifest): string[] {
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.filter((each): each is string => typeof each === "string")
        : [];
  return Object.entries(manifest).flatMap(([key, value]) => {
    if (SAID.has(key)) return [];
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return strings(value);
    if (INLINE.has(key)) return [];
    return Object.values(value).flatMap((each: unknown) =>
      typeof each === "object" && each !== null && !Array.isArray(each)
        ? strings((each as { source?: unknown }).source)
        : strings(each),
    );
  });
}

/**
 * The paths that lead out of the plugin's folder, as written or by a link:
 * a manifest could name any file the person can read.
 */
function pathsOutside(folder: string, manifest: Manifest) {
  const real = realRoot(folder);
  return [...new Set([...manifestPaths(manifest), ...PLACES])].filter(
    (path) => {
      const full = resolve(folder, path);
      return (
        !within(full, [resolve(folder)]) ||
        (existsSync(full) && !within(realpathSync(full), [real]))
      );
    },
  );
}

/** One plugin being read: its folder, manifest, and what isn't carried. */
type Plugin = {
  folder: string;
  roots: Roots;
  manifest: Manifest;
  at: string;
  losses: string[];
};

/** The manifest, or null when it isn't a JSON object (listed as unreadable). */
function manifestOf(d: PluginDiscovery, file: SourceFile): Manifest | null {
  try {
    const parsed: unknown = JSON.parse(file.content.toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Manifest;
  } catch {
    // Said below, as any file that can't be read as what it was taken for.
  }
  d.found.unreadable.push(`${file.shown}: it isn't a JSON object`);
  return null;
}

/** The folders a part is in: its default, then any the manifest names. */
function partPaths(plugin: Plugin, key: string) {
  const value = plugin.manifest[key];
  const listed =
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.filter((each): each is string => typeof each === "string")
        : [];
  return [key, ...listed].map((each) => join(plugin.folder, each));
}

/** Its agents, as Claude Code agents, wherever the manifest puts them. */
function readAgents(d: PluginDiscovery, plugin: Plugin) {
  for (const agents of partPaths(plugin, "agents")) {
    const kind = d.kind(agents, plugin.roots);
    if (kind === "file") d.agent(agents, "claude-code", plugin.roots);
    if (kind !== "folder") continue;
    for (const file of walk(agents, plugin.roots, d.skip))
      if (file.endsWith(".md"))
        d.agent(join(agents, file), "claude-code", plugin.roots);
  }
}

/**
 * Its skills, wherever the manifest puts them, marked as the plugin's. One
 * that names the plugin's own folder is said: no copy of it can.
 */
function readSkills(d: PluginDiscovery, plugin: Plugin) {
  const before = d.found.skills.length;
  for (const skills of partPaths(plugin, "skills"))
    if (d.kind(skills, plugin.roots) === "folder")
      d.skillsIn(skills, plugin.roots);
  for (const skill of d.found.skills.slice(before)) {
    skill.plugin = true;
    const naming = skill.files.filter(({ content }) =>
      content.includes("CLAUDE_PLUGIN_ROOT"),
    );
    if (naming.length > 0)
      plugin.losses.push(
        `${plugin.at}: skill ${skill.name} names ${PLUGIN_ROOT} in ${naming.map(({ path }) => path).join(", ")}, which only an installed plugin has: change it to a path in the project`,
      );
  }
}

/** What it brings that nothing in nodrail.yaml carries, each named. */
function notCarried(d: PluginDiscovery, plugin: Plugin) {
  const { at, losses, manifest, roots } = plugin;
  for (const key of Object.keys(manifest))
    if (!PLUGIN_META.has(key))
      losses.push(
        `${at}: ${key} isn't carried; it stays with the plugin while it is installed`,
      );
  for (const commands of partPaths(plugin, "commands"))
    if (d.kind(commands, roots) !== null)
      losses.push(
        `${at}: its commands (${d.shown(commands)}) aren't carried. They stay with the plugin while it is installed; a skill carries the same procedure in nodrail.yaml`,
      );
  const hooks = join(plugin.folder, "hooks", "hooks.json");
  if (manifest.hooks !== undefined || d.kind(hooks, roots) === "file")
    losses.push(
      `${at}: its hooks aren't carried. While the plugin stays installed they keep running beside Nodrail's hook, which judges agents' tool calls, not what another hook runs; put what they check in rules or checks to have Nodrail enforce it`,
    );
}

/** The file its MCP servers are in: `.mcp.json`, or what the manifest says. */
function serversFile(d: PluginDiscovery, plugin: Plugin): SourceFile | null {
  const { folder, manifest, roots } = plugin;
  const inline = manifest.mcpServers;
  if (typeof inline === "object" && inline !== null) {
    const full = join(folder, ".claude-plugin", "plugin.json");
    return {
      full,
      shown: d.shown(full),
      content: Buffer.from(JSON.stringify({ mcpServers: inline })),
    };
  }
  const full = join(folder, typeof inline === "string" ? inline : ".mcp.json");
  return d.kind(full, roots) === "file" ? d.source(full, roots) : null;
}

/**
 * Its MCP servers, as connections. One run from `${CLAUDE_PLUGIN_ROOT}` gets
 * the plugin's folder in its place, a path every clone has, when the plugin
 * is in the project; from outside it, it isn't carried.
 */
function readServers(d: PluginDiscovery, plugin: Plugin) {
  const file = serversFile(d, plugin);
  if (file === null) return;
  const servers = jsonServers("claude-code", file);
  if (typeof servers === "string") {
    d.found.unreadable.push(servers);
    return;
  }
  const inside = d.realIn(plugin.folder);
  for (const server of servers) {
    const said = [server.command ?? "", ...server.args];
    if (!said.some((part) => part.includes(PLUGIN_ROOT)))
      d.found.servers.push(server);
    else if (inside === null)
      plugin.losses.push(
        `${plugin.at}: server ${server.name} runs from ${PLUGIN_ROOT}, and the plugin is outside the project, so it isn't carried. Copy the plugin into the project, then import it from there`,
      );
    else {
      const here = (part: string) =>
        part.split(PLUGIN_ROOT).join(`./${inside}`);
      d.found.servers.push({
        ...server,
        command: server.command === null ? null : here(server.command),
        args: server.args.map(here),
      });
    }
  }
}

/**
 * Claude Code names a plugin's tools `mcp__plugin_<plugin>_<server>__…`;
 * carried as a connection, the server's tools are `mcp__<server>__…`.
 */
function renameTools(agents: FoundAgent[], name: string) {
  const prefix = `mcp__plugin_${name}_`;
  for (const agent of agents) {
    if (!agent.tools?.some((tool) => tool.startsWith(prefix))) continue;
    agent.tools = agent.tools.map((tool) =>
      tool.startsWith(prefix) ? `mcp__${tool.slice(prefix.length)}` : tool,
    );
    agent.renamedTools = true;
  }
}

/** Reads the plugin at `folder`, as `given` on the command line. */
export function readPlugin(d: PluginDiscovery, folder: string, given: string) {
  // Nothing beside the plugin, the project's other files included: a link in
  // it could lead to any of them, such as .env.
  const roots: Roots = Object.assign([realRoot(folder)], {
    only: "the plugin's folder",
  });
  const path = join(folder, ".claude-plugin", "plugin.json");
  if (d.kind(path, roots) !== "file" || !within(realpathSync(path), roots))
    throw new CliError(
      `${given}: not a Claude Code plugin (no .claude-plugin/plugin.json there).`,
    );
  const manifest = manifestOf(d, d.source(path, roots));
  if (manifest === null) return;
  const name =
    typeof manifest.name === "string" ? manifest.name : d.shown(folder);
  const plugin: Plugin = {
    folder,
    roots,
    manifest,
    at: `plugin ${name}`,
    losses: [],
  };
  const outside = pathsOutside(folder, manifest);
  if (outside.length > 0) {
    d.found.unreadable.push(
      ...outside.map(
        (path) =>
          `${plugin.at} names ${path}, which is outside the plugin's folder (or a link out of it): nothing of the plugin is read. Put it in the plugin, or point import at it yourself`,
      ),
    );
    return;
  }
  const before = d.found.agents.length;
  readAgents(d, plugin);
  readSkills(d, plugin);
  notCarried(d, plugin);
  readServers(d, plugin);
  renameTools(d.found.agents.slice(before), name);
  d.found.notes.push(
    `${plugin.at}: imported from ${d.shown(folder)}. Once nodrail.yaml carries its agents and skills, uninstall the plugin, or the host offers each of them twice`,
  );
  d.found.pluginLosses.push(...plugin.losses);
  d.host("claude-code");
}
