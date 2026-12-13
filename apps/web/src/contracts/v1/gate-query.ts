import { KEY_VALUE } from "@nodrail/sdk";
import type { Uncounted } from "@nodrail/sdk/yaml";
import { z } from "zod";
import { MAX_GATE_REQUIREMENTS, workspaceRevision } from "./evidence";
import { policyDigest } from "./runtime";

/**
 * `GET /api/v1/runtime/queries/status`: a connected hook asking for the count
 * a gate's requirement on a saved query reads (feature `gate.query`).
 */

/**
 * A requirement by where the pinned policy compiled it, and this run's value
 * of its key. Strict: a caller can't send a query, a window or a project of
 * its own, nor anything about the call the gate holds.
 */
export const queryStatusQuery = z
  .object({
    policy_digest: policyDigest,
    workspace_revision: workspaceRevision,
    /** The gate, by the id its rule file gives it. */
    gate: z.string().min(1).max(200),
    /** Among the gate's requirements on queries, from 0. */
    requirement: z.coerce
      .number()
      .int()
      .min(0)
      .max(MAX_GATE_REQUIREMENTS - 1),
    /** The run's value of the requirement's `per` key; only when it has one. */
    value: z.string().regex(KEY_VALUE).optional(),
  })
  .strict();

/**
 * Each of the query's measures (null: no step has a value to sum), or why it
 * wasn't counted. Never a part of the count: the hook holds the gate.
 */
export type QueryCount =
  | {
      values: Record<string, number | null>;
      /**
       * For a key's value (`step.keys`): the steps the query matches in that
       * value's runs, which count for no value of the key themselves.
       */
      uncounted?: number;
      /**
       * Steps left out because a report of their runs was refused after they
       * started, or their start was never seen, when there are any.
       */
      unrecorded?: number;
    }
  | { values: null; problem: Uncounted };

/**
 * The count, and what it is of, as the server read the question: the hook
 * takes no answer to another one.
 */
export type QueryStatusDto = QueryCount & {
  asked: {
    policy_digest: string;
    gate: string;
    requirement: number;
    value: string | null;
  };
};
