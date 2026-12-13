// What a call records of its run's declared keys, in the run's lock: before
// it is judged, what the environment or the branch gives; after, what a
// dispatch's validated brief gives, when the dispatch goes ahead. And where
// they go: only keys declared `share: cloud` ever leave the machine.
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { briefValueAt, groupFieldIn } from "./brief-group-field.ts";
import {
  extractKey,
  keySourceOf,
  keyValueOf,
  matchesPattern,
  sharedKeys,
  type ExtractedKey,
  type KeyDeclaration,
  type KeyDeclarations,
  type KeyInputs,
  type KeySourceKind,
  type KeyValues,
} from "./keys.ts";
import { readRun, record, runFile } from "./ledger.ts";
import { hasContracts, keysOf, type PolicyDocument } from "./policies.ts";
import { ignoredKey, pinKey, pinnedKey, pinnedKeys } from "./run-keys.ts";
import { commandProblem, readCommand, readsCommand } from "./key-command.ts";
import { countsHere, keyMismatch } from "./key-mismatch.ts";
import type { KeyProblem } from "./query-requirement.ts";
import {
  currentBranch,
  gitPlace,
  ledgerDirectory,
  type Environment,
} from "./run-key.ts";
import type { RunEvent } from "./runs.ts";
import { readRegular, writeRegular } from "./regular-file.ts";

export type KeyPlace = {
  directory: string;
  run: string;
  cwd: string;
  env: Environment;
};

/** The run's events with what was recorded, and what the hook says of it. */
type Recorded = { events: RunEvent[]; notes: string };

/** A dispatch's validated brief: the agent it starts, and its value. */
export type DispatchBrief = { agent: string; value: unknown };

/**
 * Marks kept next to a run's file, so a hook doesn't ask again what an
 * earlier one found: that the branch, read with the key's expressions,
 * gives it no value (`no-branch-<key>`, holding their digest and that of
 * the worktree's HEAD), and that an
 * environment variable was already said not to be a value for it
 * (`bad-env-<key>`). A mark outlives neither its run's file (a new run with
 * the same key starts clean) nor, for the branch, the expressions it was
 * read with. Marks are named by the key's name, never by a value.
 */
type Marked = Pick<KeyPlace, "directory" | "run">;
const markFile = (place: Marked, mark: string) =>
  `${runFile(place.directory, place.run)}.${mark}`;

function marked(place: Marked, mark: string, content: string) {
  const file = markFile(place, mark);
  if (!existsSync(file)) return false;
  if (!existsSync(runFile(place.directory, place.run))) {
    rmSync(file, { force: true });
    return false;
  }
  try {
    return readRegular(file) === content;
  } catch {
    return false;
  }
}

function setMark(place: Marked, mark: string, content: string) {
  try {
    writeRegular(markFile(place, mark), content);
  } catch {
    // Unmarked, the next call only asks again.
  }
}

const kindsOf = (declaration: KeyDeclaration) =>
  new Set(
    declaration.from.flatMap((text) => {
      const source = keySourceOf(text);
      return "problem" in source ? [] : [source.kind];
    }),
  );

/**
 * What a `no-branch-<key>` mark holds: the key's branch sources and pattern,
 * and the HEAD file they were read with, so another branch is read again.
 */
const branchMark = (declaration: KeyDeclaration, head: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        declaration.from.filter((text) => text.startsWith("branch:")),
        declaration.pattern ?? null,
        head,
      ]),
    )
    .digest("hex")
    .slice(0, 32);

/**
 * The environment variables a key reads that are set and give no value
 * for it, each said once per run.
 */
function badEnvironment(
  place: KeyPlace,
  name: string,
  declaration: KeyDeclaration,
) {
  const bad = declaration.from.flatMap((text) => {
    const source = keySourceOf(text);
    if ("problem" in source || source.kind !== "env") return [];
    const raw = place.env[source.name]?.trim();
    if (!raw) return [];
    const value = keyValueOf(raw);
    return value && matchesPattern(value, declaration.pattern)
      ? []
      : [source.name];
  });
  if (!bad.length || marked(place, `bad-env-${name}`, "1")) return "";
  setMark(place, `bad-env-${name}`, "1");
  return bad
    .map(
      (variable) =>
        `Nodrail: ${variable} isn't a value for key ${name} (a letter or digit, then letters, digits and _ . : # @ + -, at most 128 characters${declaration.pattern ? `, matching ${declaration.pattern}` : ""}), so it is ignored.\n`,
    )
    .join("");
}

/** The branch, read lazily, and remembered when it gave a key nothing. */
function branchReader(place: KeyPlace) {
  let read = false;
  let branch: string | null = null;
  return {
    branch: () => {
      if (!read) {
        branch = currentBranch(place.cwd) || null;
        read = true;
      }
      return branch;
    },
    get read() {
      return read;
    },
    get onBranch() {
      return read && branch !== null;
    },
  };
}

/**
 * What the HEAD file of the folder's worktree says (`ref: refs/heads/x`), or
 * null when it can't be read or doesn't name the branch (the reftable
 * format). No git process of its own: it only tells whether HEAD moved.
 */
function headText(cwd: string): string | null {
  const place = gitPlace(cwd);
  if (!place) return null;
  try {
    const text = readRegular(join(resolve(cwd, place.own), "HEAD"));
    return text.includes(".invalid") ? null : text.trim() || null;
  } catch {
    return null;
  }
}

type Declared = { name: string; declaration: KeyDeclaration };

/**
 * A key's value as a call of a run that has none yet finds it, from the
 * sources it can read now: the environment and the branch. A branch that
 * gave none isn't read again until another is checked out or the key's
 * expressions change. `quiet` sets no
 * mark.
 */
function foundBeforeCall(
  place: KeyPlace,
  { name, declaration }: Declared,
  { quiet = false }: { quiet?: boolean } = {},
): ExtractedKey | null {
  const branched = kindsOf(declaration).has("branch");
  // Unknown, the branch is asked of git at each call.
  const head = branched ? headText(place.cwd) : null;
  const mark = head && branchMark(declaration, head);
  const skipBranch = !!mark && marked(place, `no-branch-${name}`, mark);
  const reader = branchReader(place);
  const only: KeySourceKind[] = skipBranch ? ["env"] : ["env", "branch"];
  const found = extractKey(
    declaration,
    { env: place.env, branch: reader.branch },
    { only },
  );
  // Only a branch read that gave none: no branch at all (a detached HEAD,
  // a rebase, git failing) may give one later.
  if (!found && !quiet && !skipBranch && reader.onBranch && mark)
    setMark(place, `no-branch-${name}`, mark);
  return found;
}

/**
 * A pinned key's value as the environment gives it now: one that differs is
 * recorded as ignored and said. The branch is read again only for a gate
 * that reads the key (`keyProblems`), so git stays off every other call.
 */
const changedSincePin = (place: KeyPlace, { declaration }: Declared) =>
  extractKey(declaration, { env: place.env }, { only: ["env"] });

/** The sources a key reads live in a folder, the branch asked for once. */
function liveSources({ cwd, env }: Pick<KeyPlace, "cwd" | "env">) {
  let branch: string | null | undefined;
  return {
    env,
    branch: () => (branch ??= currentBranch(cwd, { again: true })) || null,
  };
}

/**
 * For one decision: why a requirement can't rely on the run's value of a
 * key now, or null: what the sources give in each folder the call can run in
 * (key-mismatch.ts), or what its shell command does first (key-command.ts).
 * Each folder's branch is read when first asked, and once.
 */
export function keyProblems(
  place: Pick<KeyPlace, "cwd" | "env"> & { command?: string | null },
  events: readonly RunEvent[],
  document: PolicyDocument,
): KeyProblem {
  const { command, cwd, env } = place;
  const sources = new Map<string, ReturnType<typeof liveSources>>();
  const liveIn = (folder: string) => {
    const live = sources.get(folder) ?? liveSources({ cwd: folder, env });
    sources.set(folder, live);
    return live;
  };
  return (name, covered = null) => {
    const pinned = pinnedKey(events, name);
    const declaration = keysOf(document)[name];
    if (!pinned || !declaration) return null;
    try {
      const read =
        command && readsCommand(declaration)
          ? readCommand({ command, covered }, { cwd, env })
          : null;
      const folders = read?.folders ?? [cwd];
      for (const folder of folders) {
        const problem = keyMismatch(
          { name, declaration },
          pinned,
          liveIn(folder),
        );
        if (problem) return problem;
      }
      if (!read) return null;
      const [branch, ...others] = new Set(
        folders.map((folder) => liveIn(folder).branch()),
      );
      return commandProblem(
        { name, declaration, pinned },
        read,
        others.length ? null : (branch ?? null),
      );
    } catch (error) {
      return `this run's ${name} can't be checked: ${(error as Error).message}`;
    }
  };
}

/**
 * The keys a step in this folder can't count for now: the sources there give
 * another value than the run's, or can't be read.
 */
export function unkeyedHere(
  place: Pick<KeyPlace, "cwd" | "env">,
  events: readonly RunEvent[],
  document: PolicyDocument,
): string[] {
  const live = liveSources(place);
  return Object.entries(keysOf(document)).flatMap(([name, declaration]) => {
    const pinned = pinnedKey(events, name);
    if (!pinned) return [];
    try {
      return countsHere(declaration, pinned, live) ? [] : [name];
    } catch {
      return [name];
    }
  });
}

function pinAll(
  place: KeyPlace,
  events: RunEvent[],
  keys: Readonly<KeyDeclarations>,
  {
    find,
    at,
  }: {
    find: (name: string, declaration: KeyDeclaration) => ExtractedKey | null;
    at: string;
  },
): Recorded {
  let current = events;
  let notes = "";
  for (const [name, declaration] of Object.entries(keys)) {
    const entry = pinKey(current, name, find(name, declaration), at);
    if (!entry) continue;
    const was = pinnedKey(current, name);
    record(place.directory, place.run, entry);
    current = [...current, entry];
    if (entry.ignored && was) notes += ignoredKey(entry, was);
  }
  return { events: current, notes };
}

/**
 * Before a call is judged: each declared key's value from the environment
 * or the branch, pinned. Throws when it can't be recorded.
 */
export function keysBeforeCall(
  place: KeyPlace,
  events: RunEvent[],
  options: { document: PolicyDocument; now: Date },
): Recorded {
  const keys = keysOf(options.document);
  if (!Object.keys(keys).length) return { events, notes: "" };
  let warnings = "";
  for (const [name, declaration] of Object.entries(keys))
    warnings += badEnvironment(place, name, declaration);
  const done = pinAll(place, events, keys, {
    find: (name, declaration) =>
      pinnedKey(events, name)
        ? changedSincePin(place, { name, declaration })
        : foundBeforeCall(place, { name, declaration }),
    at: options.now.toISOString(),
  });
  return { ...done, notes: warnings + done.notes };
}

/**
 * A brief field's value for a key, when the started agent's brief declares
 * it as a reported, unclassified scalar, as compile checked: the same
 * check a limit per brief field makes. A number is read as its digits.
 */
export function briefReader(
  document: PolicyDocument,
  brief: DispatchBrief | undefined,
): KeyInputs["brief"] {
  if (!brief || !hasContracts(document)) return undefined;
  const contract = document.briefs?.[brief.agent];
  if (!contract) return undefined;
  return (field) => {
    if (groupFieldIn(contract, field) !== "scalar") return undefined;
    const value = briefValueAt(brief.value, field.split("."));
    return typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : value;
  };
}

/**
 * After a dispatch that goes ahead: each key with a `brief:` source and no
 * value yet is read with the brief, in the key's own order. Then what the
 * brief itself gives: another value than the run's is recorded as ignored,
 * and the dispatch's step counts for neither. Throws when it can't be
 * recorded.
 */
export function keysOfDispatch(
  place: KeyPlace,
  events: RunEvent[],
  brief: DispatchBrief | undefined,
  options: { document: PolicyDocument; now: Date },
): Recorded {
  const reader = briefReader(options.document, brief);
  if (!reader) return { events, notes: "" };
  const keys = Object.fromEntries(
    Object.entries(keysOf(options.document)).filter(([, declaration]) =>
      kindsOf(declaration).has("brief"),
    ),
  );
  const at = options.now.toISOString();
  const pinned = pinAll(place, events, keys, {
    find: (name, declaration) =>
      pinnedKey(events, name)
        ? null
        : extractKey(declaration, {
            env: place.env,
            brief: reader,
            branch: () => currentBranch(place.cwd) || null,
          }),
    at,
  });
  let notes = "";
  const done = pinAll(place, pinned.events, keys, {
    find: (name, declaration) => {
      const found = extractKey(
        declaration,
        { env: {}, brief: reader },
        { only: ["brief"] },
      );
      if (found) return found;
      // A brief that gives the field, but no value for the key, is said.
      const given = declaration.from.some((text) => {
        const source = keySourceOf(text);
        if ("problem" in source || source.kind !== "brief") return false;
        const raw = reader(source.field);
        return raw !== undefined && raw !== null && raw !== "";
      });
      if (given)
        notes += `Nodrail: the brief's value for key ${name} isn't one it can have, so it is ignored.\n`;
      return null;
    },
    at,
  });
  return { ...done, notes: notes + done.notes };
}

/** The run's pinned values whose keys may leave the machine. */
export const reportedKeys = (
  events: readonly RunEvent[],
  document: PolicyDocument | undefined,
): KeyValues =>
  document ? sharedKeys(pinnedKeys(events), keysOf(document)) : {};

/**
 * Each declared key's value for a call's run now, as the call will find it
 * pinned, and where it came from: the ledger's; else what the environment
 * or the branch gives, unless an earlier call found the branch gives none.
 * Never records anything.
 */
export function currentPins(
  cwd: string,
  run: string,
  env: Environment,
  keys: Readonly<KeyDeclarations>,
): Record<string, ExtractedKey> {
  if (!Object.keys(keys).length) return {};
  const directory = ledgerDirectory(cwd, env);
  let events: RunEvent[] = [];
  try {
    events = readRun(directory, run);
  } catch {
    // Unreadable here; the run's own call refuses it with the reason.
  }
  const place = { directory, run, cwd, env };
  const found: Record<string, ExtractedKey> = {};
  for (const [name, declaration] of Object.entries(keys)) {
    const key =
      pinnedKey(events, name) ??
      foundBeforeCall(place, { name, declaration }, { quiet: true });
    if (key) found[name] = key;
  }
  return found;
}

/** The same, the values alone. */
export const currentKeys = (...of: Parameters<typeof currentPins>): KeyValues =>
  Object.fromEntries(
    Object.entries(currentPins(...of)).map(([name, { value }]) => [
      name,
      value,
    ]),
  );
