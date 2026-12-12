// Connections the host runs itself (`sign_in: host`): the host connects to
// the remote server and signs in, so its own file holds the URL, and Nodrail
// starts nothing, sees no token and asks the server nothing.
import {
  usesHostRunConnection,
  type ConnectionSpec,
  type ProjectSetup,
} from "@nodrail/sdk/yaml";
import type { ConnectionCheck } from "./connections.ts";
import type { Runtime } from "./state.ts";
import { tomlString } from "./toml.ts";

/** How a person signs in to a server the host reaches itself, by host. */
const SIGN_IN: Partial<Record<Runtime, (name: string) => string>> = {
  "claude-code": (name) => `claude mcp login ${name}`,
  codex: (name) => `codex mcp login ${name}`,
};

const hostRun = (connections: ProjectSetup["connections"]) =>
  connections.filter((each) => usesHostRunConnection(each.spec));

/**
 * What the plan says of each connection the host runs itself: how the person
 * signs in, which nodrail never does for them, and what nodrail no longer
 * holds because the host, not it, talks to the server.
 */
export function hostRunNotes(
  runtime: Runtime,
  connections: ProjectSetup["connections"],
) {
  const command = SIGN_IN[runtime];
  if (!command) return [];
  return hostRun(connections).map(
    ({ name, spec }) =>
      `Connection ${name}: after apply, sign in yourself with \`${command(name)}\`. Nodrail never sees that sign-in or its token, and apply doesn't check the server's tools. The hook still judges every call; whether the host follows a redirect from ${spec.url} is the host's to decide.`,
  );
}

/** A connection whose sign-in this host isn't known to do: plan stops. */
export function hostRunProblems(
  runtime: Runtime,
  connections: ProjectSetup["connections"],
) {
  if (SIGN_IN[runtime]) return [];
  return hostRun(connections).map(
    ({ name }) =>
      `connection ${name}: sign_in: host is set up for Claude Code and Codex, not for this host yet. Take it out and use a bearer or a header, or use another host`,
  );
}

/**
 * The project files each connection names, which agents are kept from: with
 * one the host runs, `.mcp.json` too, where Claude Code then reads its URL.
 * Codex's and Copilot's files are among the setup's places already.
 */
export const connectionFiles = (connections: ProjectSetup["connections"]) => [
  ...connections.flatMap((each) => each.files),
  ...(hostRun(connections).length > 0 ? [".mcp.json"] : []),
];

/** The host's own connection: asking for its tools would need its sign-in. */
export const unstarted = (
  name: string,
): ConnectionCheck & { unverified: true } => ({
  name: `connection ${name}`,
  ok: true,
  unverified: true,
  detail:
    "not asked for its tools: the host signs in. A declared operation the server doesn't have only shows when an agent looks for it",
});

/** A remote server's entry as Claude Code's `.mcp.json` spells it. */
export const remoteEntry = (spec: ConnectionSpec) => ({
  type: "http",
  url: spec.url,
  ...(Object.keys(spec.headers).length > 0
    ? {
        headers: Object.fromEntries(
          Object.entries(spec.headers).map(([name, value]) => [
            name,
            typeof value === "object" && "fromEnv" in value
              ? `\${${value.fromEnv}}`
              : value,
          ]),
        ),
      }
    : {}),
});

/**
 * A remote server Codex connects and signs in to itself: its URL, its plain
 * headers, and each secret one by the variable Codex reads it from.
 */
export function remoteTable(spec: ConnectionSpec) {
  const table = (key: string, entries: [string, string][]) =>
    entries.length > 0
      ? [
          `${key} = { ${entries.map(([name, value]) => `${tomlString(name)} = ${tomlString(value)}`).join(", ")} }`,
        ]
      : [];
  const headers = Object.entries(spec.headers);
  return [
    `url = ${tomlString(spec.url!)}`,
    ...table(
      "http_headers",
      headers.flatMap(([name, value]) =>
        typeof value === "string" ? [[name, value]] : [],
      ),
    ),
    ...table(
      "env_http_headers",
      headers.flatMap(([name, value]) =>
        typeof value === "object" && "fromEnv" in value
          ? [[name, value.fromEnv]]
          : [],
      ),
    ),
  ];
}
