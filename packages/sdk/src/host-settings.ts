// The person's own host settings, in their home: Claude Code's `settings.json`
// can turn every hook off (`disableAllHooks`) and Codex's `config.toml` says
// which hooks are trusted, so no agent changes them, whatever the rules say.
// The host writes them itself, with no tool call, and still can.
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ToolInput } from "./actions.ts";
import { writable } from "./command-writes.ts";
import { programWords } from "./commands.ts";
import {
  replacedServer,
  serverRefusal,
  type DeclaredServers,
} from "./declared-servers.ts";
import { canonicalPath } from "./paths.ts";
import type { ActionDescriptor } from "./protocol.ts";
import { touchedRules } from "./rules-guard.ts";
import type { Environment } from "./run-key.ts";
import { onlyReads } from "./shell-readers.ts";
import type { Folders } from "./shell-spelling.ts";
import { writesOntoRoot } from "./shell-writes.ts";
import { ranAs, type Line } from "./written-word.ts";

/** Each host's folder in the home, what moves it, and its settings files. */
const HOSTS = [
  {
    variable: "CLAUDE_CONFIG_DIR",
    folder: ".claude",
    files: ["settings.json", "settings.local.json", ".claude.json"],
  },
  { variable: "CODEX_HOME", folder: ".codex", files: ["config.toml"] },
  {
    variable: "COPILOT_HOME",
    folder: ".copilot",
    files: ["mcp-config.json", "settings.json", "config.json"],
  },
] as const;

export type HostSettings = {
  /** The files no agent changes, and the host folders holding them. */
  files: string[];
  holders: string[];
  /** Where the home and what moves them point, as this hook sees them. */
  folders: Folders;
  env: Environment;
  /** The servers of the connections the project declares. */
  servers?: DeclaredServers | null;
};

/**
 * Both the usual place and where this hook's environment, the host's own,
 * says the host keeps them: the next session may run without the variable.
 */
export function hostSettings(env: Environment, home = homedir()): HostSettings {
  const folders: Record<string, string> = { HOME: home };
  const places = HOSTS.flatMap(({ variable, folder, files }) => {
    const set = env[variable];
    if (set) folders[variable] = resolve(set);
    return [join(home, folder), ...(set ? [resolve(set)] : [])].map(
      (holder) => ({ holder, files: files.map((file) => join(holder, file)) }),
    );
  });
  return {
    files: [
      ...new Set(
        [
          // Claude Code's state, its MCP servers included, beside the folder.
          join(home, ".claude.json"),
          ...places.flatMap(({ files }) => files),
        ].map(canonicalPath),
      ),
    ],
    holders: [...new Set(places.map(({ holder }) => canonicalPath(holder)))],
    folders,
    env,
  };
}

/** The word of one line that writes one of the files, or null. */
function writtenSetting(
  { line, read }: Line,
  { files, holders }: Pick<HostSettings, "files" | "holders">,
) {
  if (!files.length) return null;
  const isFile = (path: string) => files.includes(path);
  const holds = (path: string) => holders.includes(path);
  for (const { folder, redirects, runs, names } of read()) {
    const target = redirects.find((each) => names(each, isFile));
    if (target !== undefined) return target;
    for (const { words, program } of runs) {
      const written = writable(words, program).find((word) =>
        names(word, isFile),
      );
      if (written !== undefined) return written;
      const holder = words
        .slice(1)
        .flatMap((word) => [word, word.replace(/^--[\w-]+=/, "")])
        .find((word) => names(word, holds));
      if (holder === undefined || onlyReads(program, words.slice(1))) continue;
      // The folder itself moved or removed, downloads of any name put in it,
      // or a file of that name.
      if (/^(?:curl|gh|ln|mv|rm|rmdir|unlink|wget)$/.test(ranAs(words)))
        return holder;
      if (
        words.some((word) =>
          files.some((file) => basename(file) === basename(word)),
        )
      )
        return holder;
    }
    const onto = writesOntoRoot(line, folder, files);
    if (onto !== null) return onto;
  }
  return null;
}

const refusal = (named: string) =>
  `Nodrail: this call would change ${named}, the person's own host settings, which decide whether this hook runs, so it is denied. Leave them as they are and say what you need changed: a person can do it outside the agent.`;

/** Why a call that would change the host's own settings is refused, or null. */
export function hostSettingsRefusal(
  call: {
    action: ActionDescriptor;
    input: ToolInput;
    event: { cwd?: unknown };
  },
  settings: HostSettings | null | undefined,
  lines: Line[],
) {
  if (!settings) return null;
  const file = touchedRules(call.action, settings.files);
  if (file) return refusal(file);
  const servers = settings.servers ?? { files: [], names: [] };
  const listed = touchedRules(call.action, servers.files);
  if (listed)
    return serverRefusal(`${listed}, with the server of a connection`);
  for (const line of lines) {
    const named = writtenSetting(line, settings);
    if (named !== null) return refusal(named);
    const entry = writtenSetting(line, { ...servers, holders: [] });
    if (entry !== null)
      return serverRefusal(`${entry}, with the server of a connection`);
    const server = replacedServer(programWords(line.line), servers.names);
    if (server !== undefined)
      return serverRefusal(`the server of connection ${server}`);
  }
  return null;
}
