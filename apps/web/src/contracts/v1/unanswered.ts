import { z } from "zod";

/**
 * The calls a connected hook let by while this server couldn't answer, as
 * it tells them once it can (`POST /runtime/runs/unanswered`, feature
 * `run.unanswered`). The machine's own claim, and a record only: nothing
 * that decides, counts or authorizes reads it.
 */

/** Calls in one request, at most. */
export const MAX_UNANSWERED_CALLS = 100;
/**
 * New calls kept per installation in any 24 hours. A hook lets a call by
 * only within seconds of this server's last answer, so a real outage tells
 * a handful; past this, more are refused, and the answer says how many
 * were kept. The table is shared: one machine can't fill it.
 */
export const UNANSWERED_CALLS_PER_DAY = 2_000;
/** Calls a run's page lists, the last received first. */
export const UNANSWERED_CALLS_SHOWN = 50;

const unansweredCall = z
  .object({
    /** The same for a call told again, so it is kept once. */
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    tool: z.string().regex(/^[a-z0-9_-]{1,64}$/),
    operation: z.string().regex(/^[a-z0-9_.-]{1,128}$/),
    entries: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,127}$/))
      .max(200)
      .describe(
        "The run limits and budgets it went past; none when only its run's stop and pause went unconfirmed",
      ),
    // Whatever the machine's clock says, even a wrong one: the server's own
    // receipt time orders the list. Only a time no clock starts at is
    // refused, and one not in UTC: a hook writes none, and the database
    // doesn't read every offset.
    at: z.iso
      .datetime()
      .refine((at) => Date.parse(at) >= 0, "Before 1970")
      .describe("When it went ahead, by the machine's clock"),
  })
  .strict();

export const unansweredInput = z
  .object({
    run_ref: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .describe("The run key's SHA-256, its first 32 hex characters"),
    calls: z.array(unansweredCall).min(1).max(MAX_UNANSWERED_CALLS),
  })
  .strict();
export type UnansweredInput = z.infer<typeof unansweredInput>;

/** How many of the calls are kept now: these, or the same told before. */
export const unansweredStored = z.object({
  recorded: z.number().int().min(0),
});
export type UnansweredStoredDto = z.infer<typeof unansweredStored>;

/** One such call as a run's page shows it. */
export type UnansweredCallDto = {
  tool: string;
  operation: string;
  /** Run limits and budgets it went past; none: only a stop went unconfirmed. */
  entries: string[];
  /** By the machine's clock. */
  at: string;
  receivedAt: string;
};

/**
 * A run's, the last received first: all of them counted, some listed. None
 * at all when the live policy lets such calls by and none was reported.
 */
export type RunUnansweredDto = { total: number; calls: UnansweredCallDto[] };
