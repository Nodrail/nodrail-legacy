// The decision queue's batch files, as its sender reads them and puts one
// aside, and where a project's queues stand, as `nodrail status` says it.
import { readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { Queued, QueuedUnanswered } from "./decision-report.ts";
import {
  batches,
  droppedCount,
  readStatus,
  SPOOL,
  spoolFolder,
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

const linesIn = (path: string) =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).length;

/** What became of the reports a project's hook queued for its control plane. */
export type ReportsStanding = {
  /** The control plane refused them, or no one could read them. */
  refused: number;
  lastRefusal: string | null;
  /** Never sent: the queue was full. */
  dropped: number;
  /** Never sent: an older control plane doesn't take them. */
  unsupported: number;
  /** Still to be sent. */
  waiting: number;
  /** Queued under a credential since replaced: never sent. */
  stranded: number;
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
    dropped: sum("dropped"),
    unsupported: sum("unsupported"),
    waiting: current.waiting,
    stranded: replaced.reduce((total, { waiting }) => total + waiting, 0),
  };
}

function queueStanding(folder: string) {
  const status = readStatus(folder);
  const files = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ name }) => name)
    .filter((name) => name === SPOOL || /^batch-.*\.jsonl$/.test(name));
  return {
    refused: status?.rejected ?? 0,
    lastRefusal: status?.lastRejection ?? null,
    dropped: droppedCount(folder),
    unsupported: status?.unsupported ?? 0,
    waiting: files.reduce((sum, name) => sum + linesIn(join(folder, name)), 0),
    used: statSync(folder).mtimeMs,
  };
}
