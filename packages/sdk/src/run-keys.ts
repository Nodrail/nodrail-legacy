// A run's keys, pinned in its ledger: each declared key's first value
// stands, so the run's cost, verdicts and outcomes all add up under one
// value per key. Pure.
import { z } from "zod";
import {
  KEY_NAME,
  KEY_VALUE,
  MAX_KEY_REGEX,
  type ExtractedKey,
  type KeyDeclarations,
  type KeyValues,
} from "./keys.ts";
import type { RunEvent } from "./runs.ts";

/**
 * A key's value for the run (`issue` = `ENG-123`) and the declared source
 * it came from, as written (`env:NODRAIL_ISSUE`). The first one stands for
 * the whole run, whatever source gives another later. One that differs is
 * kept with `ignored`, as a warning, and never used.
 */
export const runKeyEvent = z
  .object({
    type: z.literal("run.key"),
    at: z.iso.datetime({ offset: true }),
    name: z.string().regex(KEY_NAME),
    value: z.string().regex(KEY_VALUE),
    source: z
      .string()
      .min(1)
      .max(MAX_KEY_REGEX + 10),
    ignored: z.literal(true).optional(),
  })
  .strict();
export type RunKey = z.infer<typeof runKeyEvent>;

/**
 * A key's pinned value: its first pin that wasn't ignored, or null. Hooks
 * before 0.18.0 could pin another later; that one is read as ignored.
 */
export function pinnedKey(
  events: readonly RunEvent[],
  name: string,
): ExtractedKey | null {
  for (const event of events)
    if (event.type === "run.key" && event.name === name && !event.ignored)
      return { value: event.value, source: event.source };
  return null;
}

/** Every pinned value, by key name. */
export function pinnedKeys(events: readonly RunEvent[]): KeyValues {
  const found: KeyValues = {};
  for (const event of events)
    if (event.type === "run.key" && !event.ignored)
      found[event.name] ??= event.value;
  return found;
}

/**
 * What the run records of a value a call found for a key, if anything. A
 * key with no value is pinned to it, for good. The same value then says
 * nothing, and a different one, from any source, is recorded as `ignored`
 * (a warning a person can read with `nodrail-policy runs show`): once, or
 * at every dispatch whose brief gives it, since that dispatch's step counts
 * for no value of the key (step-keys.ts).
 */
export function pinKey(
  events: readonly RunEvent[],
  name: string,
  found: ExtractedKey | null,
  at: string,
): RunKey | null {
  if (!found) return null;
  const pinned = pinnedKey(events, name);
  const entry: RunKey = { type: "run.key", at, name, ...found };
  if (!pinned) return entry;
  if (pinned.value === found.value) return null;
  const warned =
    !found.source.startsWith("brief:") &&
    events.some(
      (event) =>
        event.type === "run.key" &&
        event.ignored &&
        event.name === name &&
        event.value === found.value,
    );
  return warned ? null : { ...entry, ignored: true };
}

/** The warning an ignored value gives on the hook's error output. */
export const ignoredKey = (entry: RunKey, pinned: ExtractedKey) =>
  `Nodrail: this run's key ${entry.name} is ${pinned.value} (from ${pinned.source}), so ${entry.value} from ${entry.source} is ignored. Start another run (NODRAIL_RUN) for another ${entry.name}.\n`;

/** The pinned values of the keys still declared. */
export const declaredPins = (
  events: readonly RunEvent[],
  declarations: Readonly<KeyDeclarations> | undefined,
): KeyValues =>
  Object.fromEntries(
    Object.entries(pinnedKeys(events)).filter(
      ([name]) => declarations?.[name] !== undefined,
    ),
  );
