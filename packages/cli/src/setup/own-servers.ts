// The MCP servers a person added to their host themselves, read from the
// host's own files, and the ones that share a declared connection's name.
// Only names are read out: never an address, a header or a command.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../config.ts";
import { CONNECTIONS_FILE } from "./connections.ts";
import { json, object } from "./hook-settings.ts";
import { HOST_NAMES, type Runtime } from "./state.ts";

type Place = { root: string; home: string; env: Env };

/** A server of the person's: its name, its file, and whether it is only for this folder. */
export type OwnServer = { name: string; file: string; here: boolean };

/**
 * Claude Code's: ~/.claude.json, or .claude.json in CLAUDE_CONFIG_DIR,
 * holds the ones for every folder and the ones added for this one alone.
 */
export function claudeOwnServers({ root, home, env }: Place): OwnServer[] {
  const custom = env.CLAUDE_CONFIG_DIR;
  const file = `${custom ?? "~"}/.claude.json`;
  const state = json(join(custom ?? home, ".claude.json"));
  const here = object(object(state?.projects)?.[realpathSync(root)]);
  const named = (servers: unknown, only: boolean) =>
    Object.keys(object(servers) ?? {}).map((name) => ({
      name,
      file,
      here: only,
    }));
  return [...named(state?.mcpServers, false), ...named(here?.mcpServers, true)];
}

/** The file Codex reads the person's settings from, and how to show it. */
export function codexOwnConfig({ home, env }: Pick<Place, "home" | "env">) {
  const file = `${env.CODEX_HOME ?? "~/.codex"}/config.toml`;
  const path = join(env.CODEX_HOME ?? join(home, ".codex"), "config.toml");
  try {
    return { file, tables: tables(readFileSync(path, "utf8")) };
  } catch {
    return { file, tables: [] };
  }
}

/** Codex's: the `mcp_servers` tables of config.toml that aren't off. */
export function codexOwnServers(place: Place): OwnServer[] {
  const config = codexOwnConfig(place);
  return config.tables.flatMap(({ name: table, off }) => {
    const name = off ? null : /^mcp_servers\.([^.]+)$/.exec(table)?.[1];
    return name ? [{ name, file: config.file, here: false }] : [];
  });
}

/**
 * TOML tables such as `mcp_servers.docs`, read without a TOML parser, and
 * whether each is switched off (`enabled = false`).
 */
function tables(text: string) {
  const heads = [...text.matchAll(/^[ \t]*\[([^\]]+)\][ \t]*$/gm)];
  return heads.map((head, index) => {
    const body = text.slice(
      head.index + head[0].length,
      heads[index + 1]?.index ?? text.length,
    );
    return {
      name: head[1]!.trim().replace(/"/g, ""),
      off: /^[ \t]*enabled[ \t]*=[ \t]*false\b/m.test(body),
    };
  });
}

/** `-` and `_` are one to Codex, and to the hook that reads its calls. */
const alike = (name: string) => name.replaceAll("-", "_");

/**
 * A warning for each server of the person's own with a declared
 * connection's name. What the host then does is the host's: Claude Code's
 * side is as its documentation gives it, Codex's as Codex 0.177 did it.
 */
export function sameNameNotes(
  runtime: Runtime,
  declared: readonly { name: string }[],
  place: Place,
): string[] {
  const own =
    runtime === "claude-code"
      ? claudeOwnServers(place)
      : runtime === "codex"
        ? codexOwnServers(place)
        : [];
  return own.flatMap((server) => {
    const name = declared.find(
      (each) => alike(each.name) === alike(server.name),
    )?.name;
    if (name === undefined) return [];
    const where = `${server.file}${server.here ? ", for this folder" : ""}`;
    return [
      `connection ${name}: your own ${HOST_NAMES[runtime]} settings have a server named ${server.name} too (${where}). ${effect(runtime, name, server)} Rename or remove yours, unless you mean it.`,
    ];
  });
}

function effect(runtime: Runtime, name: string, server: OwnServer) {
  if (server.name !== name)
    return "The host loads both, and the hook takes a call to either as the connection's.";
  if (runtime === "codex")
    return "Codex merges the two, setting by setting, and doesn't start when they don't fit together.";
  return server.here
    ? "Claude Code's documentation says it uses yours here, not the declared one."
    : "Claude Code's documentation says it uses the declared one here, not yours.";
}

/** The same for a host already set up, by the connections apply wrote. */
export const appliedSameNameNotes = (runtime: Runtime, place: Place) =>
  sameNameNotes(
    runtime,
    Object.keys(
      object(json(join(place.root, CONNECTIONS_FILE))?.connections) ?? {},
    ).map((name) => ({ name })),
    place,
  );
