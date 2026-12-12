import { reviewableLine } from "@nodrail/sdk/ledger";
import { launcher } from "./launcher.ts";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  isRemote,
  pluginCalls,
  usesHostRunConnection,
} from "@nodrail/sdk/yaml";
import { remoteHeaders, remoteTools } from "../connectors/mcp-http.ts";
import type {
  ConnectionSpec,
  ProjectSetup,
  SecretRef,
  SetupConnection,
} from "@nodrail/sdk/yaml";
import {
  hasSecret,
  readStatus,
  secretName,
  secretValue,
  spoolFolder,
} from "@nodrail/sdk/command-line";
import type { Env } from "../config.ts";
import type { CompiledContracts } from "../contracts/engine.ts";
import { commandForDisplay } from "../format.ts";
import { askServer } from "./json-lines.ts";
import type { DesiredFile } from "./team-files.ts";
import { mediatedContracts } from "./mediated.ts";
import { remoteEntry, unstarted } from "./host-run.ts";
import { basename, join, resolve } from "node:path";

/**
 * Where apply writes the declared connections: what the hook reads to judge
 * a call, and what `nodrail connection run` starts. It holds references to
 * secrets, never a secret.
 */
export const CONNECTIONS_FILE = ".nodrail/connections.json";

/** Where apply writes the telemetry settings, for the hook's sender. */
export const TELEMETRY_FILE = ".nodrail/telemetry.json";

/** The telemetry settings, with references to secrets, never a secret. */
export function telemetrySettings(
  root: string,
  setup: ProjectSetup,
): DesiredFile | null {
  const traces = setup.telemetry?.traces;
  if (!traces) return null;
  const settings = {
    project: basename(root),
    ...(setup.id ? { projectId: setup.id } : {}),
    traces,
  };
  return {
    path: TELEMETRY_FILE,
    content: Buffer.from(`${JSON.stringify(settings, null, 2)}\n`),
    why: `send each decision to ${traces.endpoint}`,
  };
}

/**
 * How sending decisions went, from what the sender last recorded: a note,
 * as a receiver that is down never stops a decision or the setup.
 */
export function telemetryNote(
  home: string,
  root: string,
  setup: Pick<ProjectSetup, "telemetry" | "id">,
) {
  const to = setup.telemetry?.traces?.endpoint;
  if (!to) return null;
  const unbound = setup.id
    ? ""
    : ` Reports name this project by its folder only: add \`id: ${randomUUID()}\` to nodrail.yaml and commit it, so a clone or a rename stays the same project.`;
  const status = readStatus(spoolFolder(home, join(root, TELEMETRY_FILE)));
  if (!status)
    return `Telemetry: each decision goes to ${to}; none sent yet.${unbound}`;
  const lost = [
    status.rejected ? `${status.rejected} refused by the receiver` : "",
    status.unknown ? `${status.unknown} with no readable answer` : "",
    status.dropped > 0 ? `${status.dropped} dropped` : "",
  ].filter(Boolean);
  const losses = lost.length > 0 ? `; ${lost.join(", ")}` : "";
  const why = status.lastRejection ? ` (${status.lastRejection})` : "";
  return status.error
    ? `Telemetry is degraded: ${status.error} at ${status.at}${losses}${why}. Decisions go on as before; spans wait, up to a limit.${unbound}`
    : `Telemetry: ${status.sent} kept by ${to}${losses}${why}; last at ${status.at}.${unbound}`;
}

/**
 * The hook's flags for the setup's connections and telemetry, if any.
 */
export function hookReads(setup: ProjectSetup, path: (file: string) => string) {
  return [
    ...(setup.connections.length > 0 || pluginServers(setup)
      ? [`--connections ${path(CONNECTIONS_FILE)}`]
      : []),
    ...(setup.telemetry?.traces ? [`--telemetry ${path(TELEMETRY_FILE)}`] : []),
  ]
    .map((flag) => ` ${flag}`)
    .join("");
}

/** The arguments a host starts a connection with: nodrail runs it. */
export const runnerArgs = (file: string, name: string) => [
  "connection",
  "run",
  file,
  name,
];

/** Resolve the built-in CLI in the generated copy, without changing the declaration. */
function connectionLaunch(spec: ConnectionSpec): ConnectionSpec {
  if (spec.command === undefined) return spec;
  return spec.command === "nodrail"
    ? {
        ...spec,
        command: launcher.command,
        args: [...launcher.args, ...spec.args],
      }
    : spec;
}

export function connectionsFile(
  setup: ProjectSetup,
  contracts: CompiledContracts | null = null,
): DesiredFile | null {
  if (setup.connections.length === 0 && !pluginServers(setup)) return null;
  const connections = Object.fromEntries(
    setup.connections.map((each) => [each.name, connectionLaunch(each.spec)]),
  );
  // Plugin servers apart: the host starts them, so only the hook reads them.
  const plugins = pluginCalls(
    Object.fromEntries(setup.plugins.map((each) => [each.name, each.spec])),
  );
  const mediated = mediatedContracts(
    setup.connections.map((each) => each.name),
    contracts,
  );
  return {
    path: CONNECTIONS_FILE,
    content: Buffer.from(
      `${JSON.stringify(
        {
          connections,
          ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
          ...(mediated ? { contracts: mediated } : {}),
        },
        null,
        2,
      )}\n`,
    ),
    why: "the tool connections, for the hook and to start them",
  };
}

/** Whether a plugin brings a server whose calls the hook must read. */
const pluginServers = (setup: Partial<Pick<ProjectSetup, "plugins">>) =>
  (setup.plugins ?? []).some(
    (plugin) => Object.keys(plugin.spec.servers).length > 0,
  );

/** The names a host must pass through for `fromEnv` secrets to reach it. */
export const envNames = (spec: ConnectionSpec) =>
  [
    ...Object.values(spec.env),
    ...Object.values(spec.headers),
    ...(spec.bearer ? [spec.bearer] : []),
  ].flatMap((value) =>
    typeof value === "object" && "fromEnv" in value ? [value.fromEnv] : [],
  );

/** What every process needs to run at all; nothing else is inherited. */
const BASE = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "SHELL",
  "SystemRoot",
  "PATHEXT",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
];

/** A plain value naming a project path, such as `./memory/desk.jsonl`. */
export const projectPath = (value: string) => value.startsWith("./");

/**
 * A connection's environment: the few variables every program needs, its
 * plain values, and its secrets read now. The rest of the host's
 * environment, other secrets included, stays out. A `./` value is a path in
 * the project, given whole: a server may resolve a relative path against
 * its own install folder, not the folder it runs in.
 */
export function connectionEnv(spec: ConnectionSpec, env: Env, root: string) {
  const result: Record<string, string> = {};
  for (const name of BASE)
    if (env[name] !== undefined) result[name] = env[name]!;
  for (const [name, value] of Object.entries(spec.env))
    result[name] =
      typeof value !== "string"
        ? secretValue(value, env)
        : projectPath(value)
          ? resolve(root, value)
          : value;
  return result;
}

/** A check line, as plan shows them. */
export type ConnectionCheck = { name: string; ok: boolean; detail: string };

/**
 * Each secret the setup names: who gets it (a connection, or the telemetry
 * sender for its headers), and whether it is there.
 */
export function secretChecks(
  setup: Pick<ProjectSetup, "connections" | "telemetry">,
  env: Env,
): ConnectionCheck[] {
  type User = { ref: SecretRef; given: string[]; host: string[] };
  const users = new Map<string, User>();
  const add = (
    value: string | SecretRef,
    receiver: string,
    by: "given" | "host" = "given",
  ) => {
    if (typeof value === "string") return;
    const key = secretName(value);
    const entry = users.get(key) ?? { ref: value, given: [], host: [] };
    entry[by].push(receiver);
    users.set(key, entry);
  };
  for (const { name, spec } of setup.connections)
    for (const value of [
      ...Object.values(spec.env),
      ...Object.values(spec.headers),
      ...(spec.bearer ? [spec.bearer] : []),
    ])
      add(
        value,
        `connection ${name}`,
        usesHostRunConnection(spec) ? "host" : "given",
      );
  for (const value of Object.values(setup.telemetry?.traces?.headers ?? {}))
    add(value, "the telemetry sender");
  if (setup.telemetry?.traces?.bearer)
    add(setup.telemetry.traces.bearer, "the telemetry sender");
  return [...users].map(([key, { ref, given, host }]) => {
    // A Keychain service is the manifest's own text.
    const name = reviewableLine(`secret ${key}`);
    if (!hasSecret(ref, env)) {
      const who = [...given, ...host].join(", ");
      return { name, ok: false, detail: `missing; ${who} needs it` };
    }
    // Nodrail can't say who else gets one the host reads for itself.
    const only = host.length > 0 ? "" : "only ";
    const detail = [
      "set",
      ...(given.length > 0 ? [`given ${only}to ${given.join(", ")}`] : []),
      ...(host.length > 0
        ? [`the host reads it itself and sends it for ${host.join(", ")}`]
        : []),
    ].join("; ");
    return { name, ok: true, detail };
  });
}

/**
 * What a connection runs, as plan shows it before anything starts: its
 * command line, and its environment by name, secrets marked.
 */
export const connectionLine = (connection: SetupConnection) =>
  reviewableLine(lineOf(connection));

function lineOf({ name, spec }: SetupConnection) {
  if (spec.url !== undefined) {
    const operations = Object.keys(spec.operations).join(", ");
    const headers = [
      ...(spec.bearer
        ? [`a bearer token (secret ${secretName(spec.bearer)})`]
        : []),
      ...Object.entries(spec.headers).map(([key, value]) =>
        typeof value !== "string"
          ? `${key} (secret ${secretName(value)})`
          : key,
      ),
    ];
    const sends = headers.length > 0 ? `; sends ${headers.join(", ")}` : "";
    return usesHostRunConnection(spec)
      ? `${name}: the host itself connects to the remote server ${spec.url} and signs in${sends}. Operations: ${operations}`
      : `${name}: calls the remote server ${spec.url}, the only URL it reaches${sends}. Operations: ${operations}`;
  }
  const command = commandForDisplay([spec.command!, ...spec.args]);
  const env = Object.entries(spec.env).map(([key, value]) =>
    typeof value !== "string"
      ? `${key} (secret ${secretName(value)})`
      : projectPath(value)
        ? `${key}=${value}`
        : key,
  );
  const data = spec.data
    ? `; keeps ${spec.data.join(", ")}, which agents reach only through it`
    : "";
  return `${name}: runs ${command}${env.length > 0 ? `; with ${env.join(", ")}` : ""}${data}`;
}

/**
 * The data of connections apply last set up that nodrail.yaml no longer
 * declares: apply removes the connection, never what it kept.
 */
export function goneDataNotes(
  data: Record<string, string[]> | undefined,
  setup: Pick<ProjectSetup, "connections">,
) {
  const declared = new Set(setup.connections.map((each) => each.name));
  return Object.entries(data ?? {})
    .filter(([name]) => !declared.has(name))
    .map(
      ([name, paths]) =>
        `Connection ${name} is gone from nodrail.yaml: apply removes it, and keeps its data at ${paths.join(", ")}, which agents can then reach with file tools. Move or delete it yourself if they shouldn't.`,
    );
}

/**
 * Starts each connection once, as the host would, to list its tools. Only
 * `apply` does this, after the person accepted the plan: until then, no code
 * from the project runs and no secret is read.
 */
export function startChecks(input: {
  root: string;
  setup: Pick<ProjectSetup, "connections">;
  env: Env;
}): Promise<ConnectionCheck[]> {
  return Promise.all(
    input.setup.connections.map(({ name, spec }) =>
      usesHostRunConnection(spec)
        ? Promise.resolve(unstarted(name))
        : healthCheck({ root: input.root, name, spec, env: input.env }),
    ),
  );
}

const HEALTH_TIMEOUT = 15_000;

/**
 * Starts the connection once, as the host would, and asks for its tools:
 * it calls none. Each declared operation must be one of them, with the
 * argument its resource comes from.
 */
export async function healthCheck(input: {
  root: string;
  name: string;
  spec: ConnectionSpec;
  env: Env;
}): Promise<ConnectionCheck> {
  const { name, spec } = input;
  const check = (ok: boolean, detail: string) => ({
    name: `connection ${name}`,
    ok,
    detail,
  });
  let tools: { name?: string; inputSchema?: { properties?: object } }[];
  try {
    tools = await listTools(input);
  } catch (error) {
    const why = (error as Error).message;
    // Nothing was sent to sign in with, and the server asked for it.
    const signIn =
      isRemote(spec) &&
      why.includes("HTTP 401") &&
      !spec.bearer &&
      Object.keys(spec.headers).length === 0
        ? ". It wants a sign-in: add a bearer or a header, or, if it uses OAuth, sign_in: host"
        : "";
    return check(false, `didn't start: ${why}${signIn}`);
  }
  const missing: string[] = [];
  for (const [operation, { resource }] of Object.entries(spec.operations)) {
    const tool = tools.find((each) => each.name === operation);
    if (!tool) missing.push(`no tool ${operation}`);
    else if (
      resource &&
      !Object.hasOwn(tool.inputSchema?.properties ?? {}, resource.from)
    )
      missing.push(`${operation} takes no ${resource.from}`);
  }
  return missing.length > 0
    ? check(false, `doesn't match its declaration: ${missing.join("; ")}`)
    : check(true, `offers ${Object.keys(spec.operations).join(", ")}`);
}

type Tool = { name?: string; inputSchema?: { properties?: object } };

function listTools(input: {
  root: string;
  spec: ConnectionSpec;
  env: Env;
}): Promise<Tool[]> {
  if (isRemote(input.spec))
    return remoteTools(
      input.spec.url,
      remoteHeaders(input.spec, input.env),
      HEALTH_TIMEOUT,
    );
  const { command, args } = connectionLaunch(input.spec);
  return askServer<Tool[]>({
    command: command!,
    args,
    cwd: input.root,
    env: connectionEnv(input.spec, input.env, input.root),
    timeout: HEALTH_TIMEOUT,
    first: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "nodrail-plan", version: "0" },
      },
    },
    answer: (message, send, finish) => {
      if (message.id === 1) {
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      } else if (message.id === 2)
        finish((message.result as { tools?: Tool[] } | undefined)?.tools ?? []);
    },
  });
}

/**
 * Each connection as an MCP server entry nodrail starts, by the connections
 * file's full path; a fromEnv secret is passed by name, as the host expands
 * it, never written. `shape` adds the host's own fields. One the host signs
 * in to is the host's own remote entry instead: its URL, and its headers.
 */
export function mcpServerEntries(
  root: string,
  connections: ProjectSetup["connections"],
  shape: Record<string, unknown>,
) {
  const file = join(realpathSync(root), CONNECTIONS_FILE);
  return Object.fromEntries(
    connections.map(({ name, spec }) => {
      if (usesHostRunConnection(spec)) return [name, remoteEntry(spec)];
      const names = envNames(spec);
      const env = Object.fromEntries(
        names.map((each) => [each, `\${${each}}`]),
      );
      return [
        name,
        {
          ...shape,
          command: launcher.command,
          args: [...launcher.args, ...runnerArgs(file, name)],
          ...(names.length > 0 ? { env } : {}),
        },
      ];
    }),
  );
}
