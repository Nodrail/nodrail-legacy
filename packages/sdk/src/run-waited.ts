// What a call that waited for a run limit's slot leaves in its run's ledger:
// the limits that held it, how long, and whether it got in.
import { z } from "zod";
import { runName } from "./policies.ts";

/**
 * How a wait ended: the call got a slot, was denied one, or the control
 * plane that counts it stopped answering.
 */
export const waitOutcomes = ["admitted", "denied", "unanswered"] as const;

/** A wait as the gate measured it (limit-wait.ts). */
export type LimitWait = {
  /**
   * The limits, by id, that held the call: those still full when it was
   * denied, else every one it waited on.
   */
  limits: string[];
  /** Measured, from the first look that found no slot to the answer. */
  waited_ms: number;
  /** The seconds the limits let it wait. */
  wait: number;
  outcome: (typeof waitOutcomes)[number];
};

/**
 * Says whether a limit's `wait` is long enough, and nothing more: no
 * decision reads it. A `run.*` type, so an older reader reads past it, and
 * read whatever a later nodrail added to it, an unknown outcome or field;
 * written strictly (`writtenRecord`). It holds no command, argument or key's
 * value.
 */
export const runWaitedEvent = z.object({
  type: z.literal("run.waited"),
  step: z.string().min(1).max(200).nullable(),
  agent: runName,
  at: z.iso.datetime({ offset: true }),
  /** `host:<the host's id for the call>`, as its action's. */
  key: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}:[\x21-\x7e]{1,200}$/)
    .optional(),
  limits: z.array(z.string().min(1).max(128)).max(200),
  waited_ms: z.number().nonnegative(),
  wait: z.number().nonnegative(),
  /** One of `waitOutcomes`, or one a later nodrail added. */
  outcome: z.string().min(1).max(64),
});

/** The event as this version writes it. */
export const writtenWait = runWaitedEvent
  .extend({ outcome: z.enum(waitOutcomes) })
  .strict();
