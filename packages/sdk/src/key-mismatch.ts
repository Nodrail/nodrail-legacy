// Whether a run's key still is what its sources give now. A run keeps the
// first value of a key, so a session that moved to another branch, or whose
// environment names another value, no longer works on what the key says: a
// requirement that reads the key isn't met until they agree. Pure.
import {
  extractKey,
  sourceKind,
  type ExtractedKey,
  type KeyDeclaration,
} from "./keys.ts";

/** Where the environment and the branch are read now, once each is needed. */
export type LiveSources = {
  env: Readonly<Record<string, string | undefined>>;
  /** The branch checked out now, or null with none. */
  branch: () => string | null;
};

type Declared = { name: string; declaration: KeyDeclaration };

/**
 * The key's value as its environment variables and branch give it together,
 * in their declared order, or null. A brief says nothing here: only a
 * dispatch has one.
 */
export const liveKey = (declaration: KeyDeclaration, live: LiveSources) =>
  extractKey(declaration, live, { only: ["env", "branch"] });

/** A source as a person knows it: the variable's name, or the branch. */
const said = (source: string) => {
  const kind = sourceKind(source);
  if (kind === "env") return source.slice("env:".length);
  if (kind === "brief") return "a dispatch's brief";
  return kind === "branch" ? "the branch" : source;
};

/** A way to give the run a value that counts, from the declared sources. */
function howToGive({ name, declaration }: Declared) {
  const kinds = new Map(
    declaration.from.map((source) => [sourceKind(source), source]),
  );
  const env = kinds.get("env");
  const ways = [
    ...(env ? [`with ${said(env)} set`] : []),
    ...(kinds.has("branch") ? [`on a branch that names the ${name}`] : []),
  ];
  return ways.length
    ? `start a new session ${ways.join(", or ")}`
    : `add an env: or branch: source to keys.${name}.from, and start a new session`;
}

/**
 * Why the run's value of a key can't be relied on now, or null: its
 * environment variables and branch together give another value; or the value
 * came from the branch, which gives none now; or it came only from the brief
 * of a dispatch, which an agent writes.
 */
export function keyMismatch(
  declared: Declared,
  pinned: ExtractedKey,
  live: LiveSources,
): string | null {
  const { name, declaration } = declared;
  const is = `this run's ${name} is ${pinned.value} (from ${said(pinned.source)})`;
  const now = liveKey(declaration, live);
  if (now && now.value !== pinned.value)
    return `${is}, and ${said(now.source)} gives ${now.value}: start a new session on this branch, or one with another NODRAIL_RUN, and get ${now.value} reviewed and checked there. If ${now.value} isn't another ${name}, change which source is read first in keys.${name}.from, add a pattern, or rename the branch`;
  if (now) return null;
  const kind = sourceKind(pinned.source);
  if (kind === "branch")
    return `${is}, and the branch gives none now: go back to ${pinned.value}'s branch, or start a new session on this one`;
  return kind === "brief"
    ? `${is}, which groups and limits the run but meets no gate: ${howToGive(declared)}`
    : null;
}

/**
 * Whether a step working in this folder now can count for the run's value:
 * not when the sources there give another, nor when nothing but a dispatch's
 * brief ever gave it. A folder whose branch names no value says nothing.
 */
export function countsHere(
  declaration: KeyDeclaration,
  pinned: ExtractedKey,
  live: LiveSources,
) {
  const now = liveKey(declaration, live);
  return now
    ? now.value === pinned.value
    : sourceKind(pinned.source) !== "brief";
}
