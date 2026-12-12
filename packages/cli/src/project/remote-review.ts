// What a lock's review says of the remote MCP servers: what each was in the
// nodrail.yaml the last committed lock was made from, and what it is now.
// Text from a manifest is written out, so none of it can hide or move what
// the reviewer reads.
import {
  REMOTE_CONNECTION_ENGINE_LEVEL,
  remoteAddress,
} from "@nodrail/sdk/yaml";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { reviewableAddress, reviewableLine } from "@nodrail/sdk/ledger";
import { LOCK_FILE, MANIFEST_FILE, sha256, type Lock } from "./lockfile.ts";
import type { ProjectPlan } from "./project.ts";
import type { Baseline } from "./review.ts";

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

/** The remote servers as last reviewed, or why they can't be known. */
export type Reviewed = { remotes: Remotes } | { noRemotes: string };
type Remotes = Record<string, Remote>;

/**
 * The remote servers of the nodrail.yaml a lock was made from, which it
 * names by its digest, found among these texts. A lock below the level a
 * remote server asks for had none, whatever is found.
 */
function remotesAsLocked(
  lock: Lock,
  texts: Iterable<string | null>,
  missing: string,
): Reviewed {
  if (lock.engine < REMOTE_CONNECTION_ENGINE_LEVEL) return { remotes: {} };
  for (const text of texts) {
    if (text === null) continue;
    // Git may keep the line ends of a file locked with Windows' own.
    const digests = [text, text.replace(/\r?\n/g, "\r\n")].map(sha256);
    if (!digests.includes(lock.manifest.sha256)) continue;
    try {
      const { connections } = record(parse(text));
      return { remotes: remotesOf(Object.entries(record(connections))) };
    } catch {
      break;
    }
  }
  return { noRemotes: missing };
}

/**
 * For the lock as last committed: the nodrail.yaml at HEAD, or, when it was
 * committed again since without a new lock, the one committed with the lock.
 */
export function committedRemotes(root: string, lock: Lock): Reviewed {
  const at = (revision: string) => {
    const shown = git(root, ["show", `${revision}:./${MANIFEST_FILE}`]);
    return shown.status === 0 ? shown.stdout : null;
  };
  function* texts() {
    yield at("HEAD");
    const commit = git(root, ["log", "-1", "--format=%H", "--", LOCK_FILE]);
    if (commit.stdout) yield at(commit.stdout.trim());
  }
  return remotesAsLocked(
    lock,
    texts(),
    `the ${MANIFEST_FILE} the last committed ${LOCK_FILE} was made from isn't in this clone's history (a shallow clone, or the two were committed apart)`,
  );
}

/** For the lock on disk, with no git: nodrail.yaml, until it is changed. */
export function remotesOnDisk(root: string, lock: Lock | null): Reviewed {
  if (lock === null) return { remotes: {} };
  let text: string | null = null;
  try {
    text = readFileSync(join(root, MANIFEST_FILE), "utf8");
  } catch {
    // Not there: nothing to compare with.
  }
  return remotesAsLocked(
    lock,
    [text],
    `this isn't a git repository, or git can't be run, so the ${MANIFEST_FILE} that was locked isn't kept`,
  );
}

/** The review's lines on remote servers, after what they are compared with. */
export function remoteLines(
  { remotes, noRemotes, source }: Baseline,
  plan: ProjectPlan,
) {
  const changes = remoteChanges(remotes ?? {}, plan).map((line) => `  ${line}`);
  if (noRemotes !== undefined)
    return [
      `Remote servers: nothing to compare with: ${noRemotes}.${changes.length > 0 ? " Each is shown as added." : ""} If one is gone, it can't be shown.`,
      ...changes,
    ];
  return changes.length > 0
    ? [`Remote servers, compared with ${source}:`, ...changes]
    : [];
}

/** Whether there is something to say of them. */
export const remotesChanged = (baseline: Baseline, plan: ProjectPlan) =>
  remoteLines(baseline, plan).length > 0;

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
function remoteChanges(baseline: Record<string, Remote>, plan: ProjectPlan) {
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
