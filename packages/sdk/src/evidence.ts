// Local evidence (S05, runtime-observed): what `nodrail evidence run`
// observed, one JSON Lines file per evidence in the ledger folder, so it is
// never committed and every worktree of the repository shares it. The
// envelope is the runtime's; only `value` came from the command, and only
// after validation against the pinned contract. Readers dedupe on `event`.
// Local records can be changed by whoever owns the machine: this is the
// documented trust boundary, not an attestation. Node only.
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { withRunLock } from "./ledger.ts";
import { openRegular, readGrowing } from "./regular-file.ts";
import { KEY_NAME, KEY_VALUE } from "./keys.ts";
import { issueList } from "./runs.ts";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const time = z.iso.datetime({ offset: true });
export const evidenceName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

export { CHECK_PRODUCER } from "./accountable-document.ts";
/** The producer id of `nodrail evidence run`. */
export const EVIDENCE_RUN_PRODUCER = "cli:evidence-run";

export const evidenceEvent = z
  .object({
    type: z.literal("evidence.recorded"),
    /** Made once by the runtime; readers dedupe on it. */
    event: z.uuid(),
    evidence: evidenceName,
    /** The contract the value was validated with, and its projection. */
    contract: digest,
    projection: digest,
    producer: z
      .object({
        class: z.literal("runtime-observed"),
        id: z.string().min(1).max(100),
      })
      .strict(),
    /**
     * What the result is about: the revision the work was at before and
     * after (null when it changed or can't be read), or (engine level 10)
     * one value of a declared key. A reader that knows only revisions
     * skips a line about a key: it is never about its revision.
     */
    subject: z
      .union([
        z.object({ kind: z.literal("revision"), digest }).strict(),
        z
          .object({
            kind: z.literal("key"),
            key: z.string().regex(KEY_NAME),
            value: z.string().regex(KEY_VALUE),
          })
          .strict(),
      ])
      .nullable(),
    observed: z
      .object({
        exit_code: z.number().int(),
        started_at: time,
        finished_at: time,
        /** The check runner's: the digest of the check's definition as it ran. */
        definition: digest.optional(),
      })
      .strict(),
    validation: z
      .object({
        state: z.enum(["valid", "invalid", "missing"]),
        issues: issueList,
      })
      .strict(),
    /** The full value, local only; null unless valid. */
    value: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict()
  .refine((e) => e.validation.state === "valid" || e.value === null, {
    path: ["value"],
    message: "Only a valid value is kept",
  });
export type EvidenceEvent = z.infer<typeof evidenceEvent>;

/** The folder evidence files live in, inside the ledger folder. */
export const evidenceDirectory = (ledger: string) => join(ledger, "evidence");

export const evidenceFile = (ledger: string, name: string) =>
  join(evidenceDirectory(ledger), `${evidenceName.parse(name)}.jsonl`);

/**
 * Every readable event of one evidence, in the order recorded, once each.
 * A line that can't be read is skipped: it can never satisfy a gate, and
 * one bad line shouldn't hide the events after it.
 */
export function readEvidence(ledger: string, name: string): EvidenceEvent[] {
  const file = evidenceFile(ledger, name);
  if (!existsSync(file)) return [];
  const seen = new Set<string>();
  const events: EvidenceEvent[] = [];
  for (const line of readGrowing(file).split("\n")) {
    if (!line.trim()) continue;
    let parsed: EvidenceEvent;
    try {
      parsed = evidenceEvent.parse(JSON.parse(line));
    } catch {
      continue;
    }
    if (parsed.evidence !== name || seen.has(parsed.event)) continue;
    seen.add(parsed.event);
    events.push(parsed);
  }
  return events;
}

/** Adds one event as one whole line, under the evidence's own lock. */
export function recordEvidence(ledger: string, event: EvidenceEvent) {
  const checked = evidenceEvent.parse(event);
  const folder = evidenceDirectory(ledger);
  mkdirSync(folder, { recursive: true });
  withRunLock(folder, `evidence:${checked.evidence}`, () => {
    const file = evidenceFile(ledger, checked.evidence);
    const fd = openRegular(
      file,
      constants.O_RDWR | constants.O_CREAT | constants.O_APPEND,
    );
    try {
      // A write cut off mid-line stays its own (unreadable, skipped) line.
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      const torn =
        size > 0 &&
        readSync(fd, last, 0, 1, size - 1) === 1 &&
        last[0] !== 0x0a;
      appendFileSync(fd, `${torn ? "\n" : ""}${JSON.stringify(checked)}\n`);
    } finally {
      closeSync(fd);
    }
  });
}
