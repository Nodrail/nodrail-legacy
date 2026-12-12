// The MCP servers a person added to their host themselves, read from the
// host's own files, and the ones that share a declared connection's name.
// Only names are read out: never an address, a header or a command.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { reviewableLine } from "@nodrail/sdk/ledger";
import type { Env } from "../config.ts";
import { CONNECTIONS_FILE } from "./connections.ts";
import { json, object, type Json } from "./hook-settings.ts";
import { HOST_NAMES, type Runtime } from "./state.ts";

type Place = { root: string; home: string; env: Env };

/** A server of the person's: its name, its file, and whether it is only for this folder. */
export type OwnServer = {
  name: string;
  file: string;
  here: boolean;
  /** Switched off in that file (Codex). */
  off?: boolean;
};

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

/** The person's own Codex settings, and how to show where they are. */
export function codexOwnConfig({ home, env }: Pick<Place, "home" | "env">) {
  const file = `${env.CODEX_HOME ?? "~/.codex"}/config.toml`;
  const path = join(env.CODEX_HOME ?? join(home, ".codex"), "config.toml");
  try {
    return { file, settings: object(parseToml(readFileSync(path, "utf8"))) };
  } catch {
    // None, or one Codex can't read either.
    return { file, settings: null };
  }
}

/** The entries of one of its tables, and whether each is switched off. */
export const codexEntries = (settings: Json | null, key: string) =>
  Object.entries(object(settings?.[key]) ?? {}).map(([name, value]) => ({
    name,
    off: object(value)?.enabled === false,
  }));

/** Codex's: the `mcp_servers` of config.toml, also those switched off. */
export function codexOwnServers(place: Place): OwnServer[] {
  const { file, settings } = codexOwnConfig(place);
  return codexEntries(settings, "mcp_servers").map(({ name, off }) => ({
    name,
    file,
    here: false,
    off,
  }));
}

/**
 * A server's name as the hook compares it in `mcp__<server>__<tool>`: `-` as
 * `_`, and, as Claude Code's documentation says it names tools, every other
 * character outside letters, digits and `_` as `_` too.
 */
const alike = (runtime: Runtime, name: string) =>
  runtime === "claude-code"
    ? name.replace(/[^A-Za-z0-9_]/g, "_")
    : name.replaceAll("-", "_");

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
      (each) => alike(runtime, each.name) === alike(runtime, server.name),
    )?.name;
    if (name === undefined) return [];
    const where = `${server.file}${server.here ? ", for this folder" : ""}`;
    return [
      reviewableLine(
        `connection ${name}: your own ${HOST_NAMES[runtime]} settings have a server named ${server.name} too (${where}). ${effect(runtime, name, server)} Rename or remove yours, unless you mean it.`,
      ),
    ];
  });
}

function effect(runtime: Runtime, name: string, server: OwnServer) {
  if (server.name !== name)
    return "Their tools share their names, so the hook takes a call to either as the connection's.";
  if (server.off)
    return "Yours is switched off, and Codex then switches the declared one off too.";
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
