// The local run ledger: one JSON Lines file per run, kept inside the
// repository's git directory, so it is never committed and every worktree of
// the repository shares it. Node only; the engine itself never reads files.
import { hookTimeLeft } from "./hook-guard.ts";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";
import { withProcessLock } from "./local-lock.ts";
import { runEvent, type RunEvent } from "./runs.ts";
import { writtenRecord } from "./run-watched.ts";
import { readGrowing, appendRegular } from "./regular-file.ts";
export { ledgerDirectory, runKey, type Environment } from "./run-key.ts";

/** Past this, a run is too long to decide on; start another with NODRAIL_RUN. */
export const MAX_EVENTS = 20_000;

/** How long a hook waits for another to finish with a run. */
export const LOCK_WAIT_MS = 5000;

/** A readable name that can't escape the folder, made unique by a hash. */
export function runFile(directory: string, run: string) {
  const readable = run
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 60);
  const hash = createHash("sha256").update(run).digest("hex").slice(0, 12);
  return join(directory, `${readable || "run"}.${hash}.jsonl`);
}

/** The event types this version reads. */
const KNOWN = new Set<string>(
  runEvent.options.map((option) => option.shape.type.value),
);

/**
 * A run's own event of a type a later nodrail added (`run.*`): read past,
 * so an older reader still reads the run. Any other unknown type, or a
 * known type that doesn't parse, is a hole in the history.
 */
const laterRunEvent = (event: unknown) => {
  const type = (event as { type?: unknown } | null)?.type;
  return (
    typeof type === "string" &&
    /^run\.[a-z_.]{1,40}$/.test(type) &&
    !KNOWN.has(type)
  );
};

function parseLine(text: string, where: string) {
  try {
    const raw = JSON.parse(text) as { run?: unknown; event?: unknown };
    if (typeof raw.run !== "string") throw new Error("no run");
    if (laterRunEvent(raw.event)) return null;
    return { run: raw.run, event: runEvent.parse(raw.event) };
  } catch {
    throw new Error(`${where}: this line of the run ledger can't be read.`);
  }
}

type Line = { run: string; event: RunEvent };

/**
 * The last file read, as it was then: one call reads its run several times,
 * and a ledger only grows, so an unchanged file isn't read again.
 */
let last: { file: string; stamp: string; items: readonly Line[] } | null = null;

function readFile(file: string): readonly Line[] {
  const { ino, size, mtimeNs } = statSync(file, { bigint: true });
  const stamp = `${ino}:${size}:${mtimeNs}`;
  if (last?.file !== file || last.stamp !== stamp)
    last = { file, stamp, items: parseFile(file) };
  return last.items;
}

/**
 * Every line of a ledger file. A last line with no newline is a write that was
 * cut off, and is left out when it can't be read; any other line that can't
 * be read throws: a history with a hole in it can't be trusted to hold a gate.
 */
function parseFile(file: string): Line[] {
  const text = readGrowing(file);
  const lines = text.split("\n");
  const torn = text.endsWith("\n") ? null : lines.pop();
  const items = lines.flatMap((line, index) => {
    const item = line.trim() ? parseLine(line, `${file}:${index + 1}`) : null;
    return item ? [item] : [];
  });
  if (torn?.trim())
    try {
      const item = parseLine(torn, file);
      if (item) items.push(item);
    } catch {
      // Cut off while it was written; it never counted.
    }
  return items;
}

/** Every event of a run however long it is: for its stop, never to decide on. */
export function readWholeRun(directory: string, run: string): RunEvent[] {
  const file = runFile(directory, run);
  if (!existsSync(file)) return [];
  return readFile(file)
    .filter((item) => item.run === run)
    .map((item) => item.event);
}

/**
 * Every event of a run a decision may read, in the order recorded. A wait
 * for a slot is none (run-waited.ts), so it doesn't count toward the most
 * events a run may have; record-wait.ts bounds how many are kept.
 */
export function readRun(directory: string, run: string): RunEvent[] {
  const events = readWholeRun(directory, run).filter(
    ({ type }) => type !== "run.waited",
  );
  if (events.length >= MAX_EVENTS)
    throw new Error(
      `Run "${run}" has ${MAX_EVENTS} events. Start a new run with NODRAIL_RUN.`,
    );
  return events;
}

/**
 * Whether the file ends in the middle of a line, as a cut-off write leaves it.
 * Opened once and measured through the handle, so nothing can change the file
 * between looking and reading.
 */
function endsMidLine(file: string) {
  let handle: number;
  try {
    handle = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    const { size } = fstatSync(handle);
    if (!size) return false;
    const last = Buffer.alloc(1);
    readSync(handle, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(handle);
  }
}

/**
 * A last line with no newline is finished when it reads as an event, and
 * otherwise cut away: it was a write that never completed, and left there it
 * would become a broken line once another followed it.
 */
function repairTail(file: string) {
  if (!endsMidLine(file)) return;
  const text = readGrowing(file);
  const whole = text.slice(0, text.lastIndexOf("\n") + 1);
  try {
    parseLine(text.slice(whole.length), file);
    appendRegular(file, "\n");
  } catch {
    truncateSync(file, Buffer.byteLength(whole));
  }
}

/** Adds one event as one whole line. Call it holding the run's lock. */
export function record(directory: string, run: string, event: RunEvent) {
  mkdirSync(directory, { recursive: true });
  const file = runFile(directory, run);
  const written = writtenRecord(event) ?? runEvent.parse(event);
  const line = `${JSON.stringify({ run, event: written })}\n`;
  repairTail(file);
  appendRegular(file, line);
}

/**
 * Runs `work` while no other hook works on this run, so reading the history,
 * deciding and recording are one step. Throws when the run stays busy.
 */
export function withRunLock<T>(
  directory: string,
  run: string,
  work: () => T,
  // In a hook, no longer than the time it has left.
  wait = Math.min(LOCK_WAIT_MS, Math.max(0, hookTimeLeft())),
) {
  mkdirSync(directory, { recursive: true });
  return withProcessLock(`${runFile(directory, run)}.lock`, work, undefined, {
    wait,
    busy: `Run "${run}" is busy`,
  });
}

/**
 * Every run in the folder, by its key, read once each for listing and
 * reports. A file that can't be read throws, unless `skipped` is given:
 * then it is told why and left out, so one bad file doesn't hide every
 * other run. Never pass it where a decision rests on the runs.
 */
export function readRuns(
  directory: string,
  skipped?: (file: string, why: string) => void,
) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => {
      let items: ReturnType<typeof readFile>;
      try {
        items = readFile(join(directory, name));
      } catch (error) {
        if (!skipped) throw error;
        skipped(join(directory, name), (error as Error).message);
        return [];
      }
      const run = items[0]?.run;
      if (run === undefined) return [];
      const events = items
        .filter((item) => item.run === run)
        .map((item) => item.event);
      return [{ run, events }];
    });
}

/**
 * Every run with a line written at or after `from` (epoch ms), read for a
 * decision: a file written to since is the only kind that can hold a step
 * finished since, so older files are never opened. A file that can't be
 * read throws: a gate never rests on a history with a hole in it.
 */
export function readRunsSince(directory: string, from: number) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => {
      const file = join(directory, name);
      if (statSync(file).mtimeMs < from) return [];
      const items = readFile(file);
      const run = items[0]?.run;
      if (run === undefined) return [];
      const events = items
        .filter((item) => item.run === run)
        .map((item) => item.event);
      return [{ run, events }];
    });
}
