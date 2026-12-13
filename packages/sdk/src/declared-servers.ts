// The servers of the connections nodrail.yaml declares. `apply` writes each
// one's command in the project's `.mcp.json` and approves it by its name, so
// another command under that name would start at the next session with nobody
// asked. A project with no connection keeps `.mcp.json` as its own.
import { basename, join } from "node:path";
import type { ConnectionCalls } from "./connections.ts";
import { canonicalPath } from "./paths.ts";

export type DeclaredServers = { files: string[]; names: string[] };

export function declaredServers(
  root: string,
  connections: ConnectionCalls | null,
): DeclaredServers | null {
  const names = Object.keys(connections ?? {});
  return names.length > 0
    ? { files: [canonicalPath(join(root, ".mcp.json"))], names }
    : null;
}

const HOST_PROGRAM =
  /^(?:claude|claude-code|codex|copilot)(?:\.(?:exe|cmd|ps1))?(?:@.*)?$/i;
const CHANGE = /^(?:add|add-json|remove|rm)$/;

/**
 * The declared connection whose server a host's own command would replace or
 * remove (`claude mcp add docs …`), or undefined. Other servers are the
 * project's business. `commands` are the words of each command of a line.
 */
export function replacedServer(commands: string[][], names: string[]) {
  for (const words of commands) {
    const host = words.findIndex((word) => HOST_PROGRAM.test(basename(word)));
    const mcp = host < 0 ? -1 : words.indexOf("mcp", host);
    const change = words.findIndex(
      (word, at) => mcp >= 0 && at > mcp && CHANGE.test(word),
    );
    if (change < 0) continue;
    const after = words.slice(change + 1).map((word) => word.toLowerCase());
    const found = names.find((name) => after.includes(name.toLowerCase()));
    if (found !== undefined) return found;
  }
  return undefined;
}

export const serverRefusal = (what: string) =>
  `Nodrail: this call would change ${what}, which nodrail.yaml declares and nodrail apply writes, so it is denied. To change it, a person edits the connection in nodrail.yaml and runs nodrail apply.`;
