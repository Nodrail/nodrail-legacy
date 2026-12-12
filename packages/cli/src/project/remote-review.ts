// What a lock's review says of the remote MCP servers: what each was in the
// nodrail.yaml the last committed lock was made from, and what it is now.
// Text from a manifest is written out, so none of it can hide or move what
// the reviewer reads.
import { remoteAddress } from "@nodrail/sdk/yaml";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { reviewableAddress, reviewableLine } from "@nodrail/sdk/ledger";
import { LOCK_FILE, MANIFEST_FILE, sha256, type Lock } from "./lockfile.ts";
import type { ProjectPlan } from "./project.ts";

const git = (root: string, args: string[]) =>
  spawnSync("git", args, { cwd: root, encoding: "utf8" });

/** What a review compares of a remote server: where, what is sent, and what is called. */
export type Remote = {
  url: string;
  /** Whether the host connects and signs in itself (`sign_in: host`). */
  hostRun: boolean;
  /** Each header sent, by name: the secret it is read from, or its plain value. */
  headers: Record<string, string>;
  /** Each operation agents may call, with what a call of it names. */
  operations: Record<string, string>;
};

/**
 * The remote servers of the nodrail.yaml the committed lock was made from,
 * by connection. That is the manifest the lock names by its digest: the one
 * at HEAD, or, when nodrail.yaml was committed again since without a new
 * lock, the one committed with the lock. Found in neither, nothing is taken
 * as reviewed, so every remote server shows as new.
 */
export function lockedRemotes(
  root: string,
  lock: Lock,
): Record<string, Remote> {
  const at = (revision: string) => {
    const shown = git(root, ["show", `${revision}:./${MANIFEST_FILE}`]);
    if (shown.status !== 0) return null;
    // Git may keep the line ends of a file locked with Windows' own.
    const digests = [shown.stdout, shown.stdout.replace(/\r?\n/g, "\r\n")];
    return digests.some((text) => sha256(text) === lock.manifest.sha256)
      ? shown.stdout
      : null;
  };
  const withLock = () =>
    git(root, ["log", "-1", "--format=%H", "--", LOCK_FILE]).stdout.trim();
  const text = at("HEAD") ?? at(withLock() || "HEAD");
  if (text === null) return {};
  let connections: unknown;
  try {
    connections = (parse(text) as { connections?: unknown })?.connections;
  } catch {
    return {};
  }
  return remotesOf(Object.entries(record(connections)));
}

const record = (value: unknown) =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

/** A table with nothing but its own names: one may be called `constructor`. */
const table = <T>(entries: [string, T][]): Record<string, T> =>
  Object.assign(
    Object.create(null) as Record<string, T>,
    Object.fromEntries(entries),
  );

/** The remote ones of these connections, whichever way they were read. */
const remotesOf = (connections: [string, unknown][]): Record<string, Remote> =>
  table(
    connections.flatMap(([name, value]) => {
      const spec = record(value);
      if (typeof spec.url !== "string") return [];
      const sent = {
        ...record(spec.headers),
        ...(spec.bearer ? { "a bearer token": spec.bearer } : {}),
      };
      const remote: Remote = {
        // As the schema keeps it, so another spelling of it is no change.
        url: remoteAddress(spec.url),
        hostRun: spec.sign_in === "host",
        headers: table(
          Object.entries(sent).map(([header, from]) => [
            header,
            JSON.stringify(from),
          ]),
        ),
        operations: table(
          Object.entries(record(spec.operations))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([operation, value]) => [operation, actsOn(record(value))]),
        ),
      };
      return [[name, remote]];
    }),
  );

/** What a call of an operation names for the rules, and from which argument. */
const actsOn = ({ resource }: Record<string, unknown>) => {
  const { kind, from } = record(resource);
  return typeof kind === "string" && typeof from === "string"
    ? `the ${kind} its argument ${from} names`
    : "the tool itself, whatever its arguments";
};

/** A header by name and the secret it is read from; never a plain value. */
const headerText = ([name, from]: [string, string]) => {
  const { fromEnv, fromKeychain } = record(JSON.parse(from)) as {
    fromEnv?: string;
    fromKeychain?: { service?: string };
  };
  const secret = fromEnv ?? fromKeychain?.service;
  return secret ? `${name} (secret ${secret})` : name;
};

const HOST_RUN =
  "the host connects and signs in itself, so Nodrail neither holds it to that URL nor checks its tools";

/**
 * Each change to the remote servers agents may reach since the last review:
 * one added or gone, its URL, who connects to it, the headers sent and the
 * operations agents may call. Each is a permission change, as a rule that
 * allows more is. Without a baseline, every one is new.
 */
export function remoteChanges(
  baseline: Record<string, Remote>,
  plan: ProjectPlan,
) {
  const before = table(Object.entries(baseline));
  const after = remotesOf(
    plan.resolution.setup.connections.map(({ name, spec }) => [name, spec]),
  );
  const gone = Object.entries(before)
    .filter(([name]) => !after[name])
    .map(
      ([name, { url }]) =>
        `- connection ${name}: agents no longer call the remote server ${reviewableAddress(url)}`,
    );
  return [
    ...Object.entries(after).flatMap(([name, now]) =>
      remoteChange(`connection ${name}`, before[name], now),
    ),
    ...gone,
  ].map(reviewableLine);
}

function remoteChange(name: string, was: Remote | undefined, now: Remote) {
  const names = Object.keys(now.operations);
  const operations = names.join(", ");
  const url = reviewableAddress(now.url);
  if (!was)
    return [
      `+ ${name}: agents may call the remote server ${url} (${operations})${now.hostRun ? `; ${HOST_RUN}` : ""}`,
    ];
  const had = Object.keys(was.operations);
  const added = names.filter((each) => !had.includes(each));
  const removed = had.filter((each) => !names.includes(each));
  const mapped = names.filter(
    (each) =>
      had.includes(each) && was.operations[each] !== now.operations[each],
  );
  const sent = new Set([
    ...Object.keys(was.headers),
    ...Object.keys(now.headers),
  ]);
  const headers = [...sent].flatMap((header) => {
    const [before, next] = [was.headers[header], now.headers[header]];
    if (before === next) return [];
    if (next === undefined) return [`- ${name}: no longer sends ${header}`];
    return [
      `${before === undefined ? "+" : "~"} ${name}: ${before === undefined ? "sends" : "sends another"} ${headerText([header, next])}`,
    ];
  });
  return [
    ...(was.url === now.url
      ? []
      : [
          `~ ${name}: the remote server is now ${url}, was ${reviewableAddress(was.url)} (${operations})`,
        ]),
    ...(was.hostRun === now.hostRun
      ? []
      : [
          `~ ${name}: ${now.hostRun ? `now ${HOST_RUN}` : "Nodrail now connects to it, at that URL alone"}`,
        ]),
    ...headers,
    ...(added.length > 0
      ? [`+ ${name}: agents may also call ${added.join(", ")}`]
      : []),
    ...(removed.length > 0
      ? [`- ${name}: agents may no longer call ${removed.join(", ")}`]
      : []),
    ...mapped.map(
      (each) =>
        `~ ${name}: ${each} now acts on ${now.operations[each]}, was ${was.operations[each]}`,
    ),
  ];
}
