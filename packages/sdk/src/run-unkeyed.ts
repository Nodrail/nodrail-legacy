// A step that can't count for its run's value of a key: the sources read in
// the folder it worked in gave another value when it started or finished
// (key-mismatch.ts), or couldn't be read. Written just before the start or
// the finish, so a hook cut off between them leaves the step uncounted. A
// `run.*` type, so an older reader reads past it. It never leaves the
// machine: the step's own values go without the key.
import { z } from "zod";
import { KEY_NAME } from "./keys.ts";

export const runUnkeyedEvent = z
  .object({
    type: z.literal("run.unkeyed"),
    step: z.string().min(1).max(200),
    at: z.iso.datetime({ offset: true }),
    /** The keys it counts for no value of. */
    names: z.array(z.string().regex(KEY_NAME)).min(1).max(16),
  })
  .strict();
export type RunUnkeyed = z.infer<typeof runUnkeyedEvent>;
