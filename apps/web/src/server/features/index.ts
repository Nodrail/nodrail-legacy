import { CONTROL_PLANE_FEATURES } from "@nodrail/sdk/protocol";
import { accessSigned } from "./access-signed";
import { evidenceKeyed } from "./evidence-keyed";
import { gateQuery } from "./gate-query";
import { limitCalls } from "./limit-calls";
import { limitRetryAfter } from "./limit-retry-after";
import { runUnanswered } from "./run-unanswered";
import { stepKeys } from "./step-keys";
import type { PendingFeature } from "./pending-feature";

/** One file each, so each is implemented and turned on by itself. */
export const PENDING_FEATURES: readonly PendingFeature[] = [
  gateQuery,
  stepKeys,
  limitCalls,
  evidenceKeyed,
  limitRetryAfter,
  runUnanswered,
  accessSigned,
];

/**
 * What this server reads and does beyond what every server since
 * `@nodrail/sdk` 0.12.0 does: the `features` it answers a hook and a publish.
 */
export const servedFeatures = (pending = PENDING_FEATURES): string[] => [
  ...CONTROL_PLANE_FEATURES,
  ...pending.filter(({ served }) => served).map(({ name }) => name),
];
