// Whether a run's key still is what its sources give now. A run keeps the
// first value of a key, so a session that moved to another branch, or whose
// environment names another value, no longer works on what the key says: a
// requirement that reads the key isn't met until they agree. Pure.
import {
  extractKey,
  keySourceOf,
  type ExtractedKey,
  type KeyDeclaration,
} from "./keys.ts";

/** Where the environment and the branch are read now, once each is needed. */
export type LiveSources = {
  env: Readonly<Record<string, string | undefined>>;
  /** The branch checked out now, or null with none. */
  branch: () => string | null;
};

/** What to do: the run can't change, so the work goes on in another. */
const otherRun = (value: string) =>
  `start a new session on this branch, or one with another NODRAIL_RUN, and get what this gate needs for ${value} there`;

/**
 * Why the run's value of a key can't be relied on now, or null: an
 * environment variable or branch expression of the key gives another value,
 * or the value came from the branch, which gives none now. A brief says
 * nothing here: only a dispatch has one.
 */
export function keyMismatch(
  { name, declaration }: { name: string; declaration: KeyDeclaration },
  pinned: ExtractedKey,
  live: LiveSources,
): string | null {
  const is = `this run's ${name} is ${pinned.value}`;
  const read = (text: string) => {
    const only = { ...declaration, from: [text] };
    return extractKey(only, live, { only: ["env", "branch"] })?.value;
  };
  const sources = declaration.from.map((text) => [text, keySourceOf(text)]);
  for (const [text, source] of sources as [
    string,
    ReturnType<typeof keySourceOf>,
  ][]) {
    if ("problem" in source || source.kind === "brief") continue;
    const value = read(text);
    if (value === undefined || value === pinned.value) continue;
    const where = source.kind === "env" ? source.name : "the branch";
    return `${is}, and ${where} gives ${value}: ${otherRun(value)}`;
  }
  if (!pinned.source.startsWith("branch:") || read(pinned.source)) return null;
  return `${is}, from the branch, and the branch gives none now: go back to ${pinned.value}'s branch, or start a new session on this one`;
}
