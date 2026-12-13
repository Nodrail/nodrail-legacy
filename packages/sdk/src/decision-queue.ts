// The decision queue's batch files, as its sender reads them and puts one
// aside, and where a project's queues stand, as `nodrail status` says it.
import {
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Queued, QueuedUnanswered } from "./decision-report.ts";
import { releaseHeldLock } from "./local-lock.ts";
import { readIfThere } from "./replace-file.ts";
import {
  batches,
  droppedAt,
  droppedCount,
  readStatus,
  SPOOL,
  spoolFolder,
  writeStatus,
  type Counts,
} from "./telemetry.ts";
import { writeWhole } from "./write-whole.ts";

/** How long a batch put aside rests before it is tried again. */
const REST_MS = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const WITH_ITEM = new Set<unknown>([
  "decision",
  "step",
  "inventory",
  "lifecycle",
  "unanswered",
]);

/** A line as the hook queues it, or null: code an agent runs can write here too. */
function queued(line: string): Queued | null {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(entry)) return null;
  const { type, item, key, settlements = [] } = entry;
  const known =
    type === "outcome"
      ? typeof key === "string" &&
        Array.isArray(settlements) &&
        settlements.every(isRecord)
      : WITH_ITEM.has(type) && isRecord(item);
  return known ? (entry as Queued) : null;
}

/** A batch's entries, and how many of its lines can't be read. */
export function readBatch(path: string) {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const entries = lines.map(queued).filter((entry) => entry !== null);
  return { entries, unreadable: lines.length - entries.length };
}

/**
 * Leaves only `entries` in a batch, to be tried again after a rest, so the
 * batches behind it go meanwhile. Its file's time is when that is.
 */
export function putAside(path: string, entries: readonly QueuedUnanswered[]) {
  writeWhole(
    path,
    entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );
  const until = (Date.now() + REST_MS) / 1000;
  utimesSync(path, until, until);
}

/** The batches to send now, oldest first: those put aside rest. */
export function readyBatches(folder: string) {
  return batches(folder).filter((name) => {
    const wait = statSync(join(folder, name)).mtimeMs - Date.now();
    // A file written just now can be a little ahead of this clock; and no
    // rest is longer, whatever the clock or the file says.
    return wait < 1_000 || wait > REST_MS + 1_000;
  });
}

/** Keys recorded and their rows, kept for outcomes that come later. */
const KEPT_IDS = 2_000;
const IDS = "ids.json";

/**
 * The ids the control plane gave the decisions sent so far. Throws when they
 * can't be read: sending on without them would lose them. A file that isn't
 * JSON holds none, or the queue would never be sent again.
 */
export function readIds(folder: string): Record<string, string> {
  const text = readIfThere(join(folder, IDS));
  if (text === null) return {};
  try {
    const kept = JSON.parse(text) as unknown;
    return typeof kept === "object" && kept !== null
      ? (kept as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export function writeIds(folder: string, ids: Record<string, string>) {
  const entries = Object.entries(ids).slice(-KEPT_IDS);
  writeFileSync(join(folder, IDS), JSON.stringify(Object.fromEntries(entries)));
}

const LOCK = "sending";

/**
 * Keeps how a send went, and frees the sender's lock. What couldn't be read
 * isn't rewritten; the next wake sends again.
 */
export function finish(
  folder: string,
  went: { ids?: Record<string, string>; counts?: Counts; error?: string },
) {
  try {
    if (went.ids) writeIds(folder, went.ids);
    if (went.counts) writeStatus(folder, went.counts, went.error);
  } finally {
    releaseHeldLock(join(folder, LOCK));
  }
}

const linesIn = (path: string) =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).length;

/** What became of the reports a project's hook queued for its control plane. */
export type ReportsStanding = {
  /** The control plane refused them, or no one could read them. */
  refused: number;
  lastRefusal: string | null;
  refusedAt: string | null;
  /** Never sent: the queue was full. */
  dropped: number;
  droppedAt: string | null;
  /** Never sent: an older control plane doesn't take them. */
  unsupported: number;
  unsupportedAt: string | null;
  /** Still to be sent, and why the last try to send them failed, if it did. */
  waiting: number;
  lastFailure: { at: string; error: string } | null;
  /** Queued under a credential since replaced: never sent. */
  stranded: number;
  strandedAt: string | null;
};

/**
 * Where the reports of the project with this connection file stand, over
 * every credential it had (each has a queue of its own, and only the one
 * last used is sent); null when its hook queued none. Reads only.
 */
export function reportsStanding(
  home: string,
  file: string,
): ReportsStanding | null {
  const root = spoolFolder(home, file, "decisions");
  let queues;
  try {
    queues = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => queueStanding(join(root, name)))
      .sort((a, b) => b.used - a.used);
  } catch {
    return null;
  }
  const [current, ...replaced] = queues;
  if (!current) return null;
  const sum = (of: "refused" | "dropped" | "unsupported") =>
    queues.reduce((total, each) => total + each[of], 0);
  return {
    refused: sum("refused"),
    lastRefusal: queues.find((each) => each.lastRefusal)?.lastRefusal ?? null,
    refusedAt: latest(queues.map((each) => each.refusedAt)),
    dropped: sum("dropped"),
    droppedAt: latest(queues.map((each) => each.droppedAt)),
    unsupported: sum("unsupported"),
    unsupportedAt: latest(queues.map((each) => each.unsupportedAt)),
    waiting: current.waiting,
    lastFailure: current.waiting ? current.lastFailure : null,
    stranded: replaced.reduce((total, { waiting }) => total + waiting, 0),
    strandedAt: latest(replaced.map((each) => each.queuedAt)),
  };
}

/** The last of these times, each as `toISOString` writes it. */
const latest = (times: readonly (string | null | undefined)[]) =>
  times
    .filter((at) => typeof at === "string")
    .sort()
    .at(-1) ?? null;

function queueStanding(folder: string) {
  const status = readStatus(folder);
  const files = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ name }) => name)
    .filter((name) => name === SPOOL || /^batch-.*\.jsonl$/.test(name));
  return {
    refused: status?.rejected ?? 0,
    lastRefusal: status?.lastRejection ?? null,
    refusedAt: status?.rejectedAt,
    dropped: droppedCount(folder),
    droppedAt: droppedAt(folder),
    unsupported: status?.unsupported ?? 0,
    unsupportedAt: status?.unsupportedAt,
    lastFailure: status?.error
      ? { at: status.at, error: status.error }
      : (status?.retrying ?? null),
    queuedAt: latest(
      files.map((name) => statSync(join(folder, name)).mtime.toISOString()),
    ),
    waiting: files.reduce((sum, name) => sum + linesIn(join(folder, name)), 0),
    used: statSync(folder).mtimeMs,
  };
}
