// A run limit's answer joined to the access check's: what denies the call,
// what a watched one goes ahead past, and what is only said.
import type { HookResult } from "./actions.ts";
import type { HostDenial } from "./host-denial.ts";
import type { RunLimitAnswer } from "./limit-values.ts";
import type { WatchedDenial } from "./run-watched.ts";

/** A run limit's refusal that a watched call goes ahead past. */
export const pastLimit = (
  refusal: string,
  denial?: HostDenial,
): WatchedDenial => ({
  reason: "limit",
  refusal,
  ...(denial ? { denial } : {}),
});

/**
 * The access check's answer with the run limits' own: their refusal, as
 * what denies the call (or, watched, what it goes ahead past), or their
 * warning next to the access check's. A refused call holds no slot either
 * way, so what audit mode counts is what enforcement would.
 */
export function withRunLimits<
  T extends {
    accessRefusal?: string;
    accessDenial?: HostDenial;
    accessWarning?: string;
    watchedDenial?: WatchedDenial;
  },
>(access: T, gate: RunLimitAnswer, watch = false): T {
  const claims = gate.dispatchClaims
    ? { dispatchClaims: gate.dispatchClaims }
    : {};
  if (gate.refusal && watch)
    return {
      ...access,
      ...claims,
      watchedDenial:
        access.watchedDenial ?? pastLimit(gate.refusal, gate.denial),
    };
  if (gate.refusal)
    return {
      ...access,
      ...claims,
      accessRefusal: gate.refusal,
      ...(gate.denial ? { accessDenial: gate.denial } : {}),
    };
  const warning = [access.accessWarning, gate.warning]
    .filter(Boolean)
    .join("\n");
  return warning
    ? { ...access, ...claims, accessWarning: warning }
    : { ...access, ...claims };
}

/** A call a full run limit only warns of: it goes ahead, told so. */
export const withWarning = (
  result: HookResult,
  warning: string | undefined,
): HookResult =>
  warning ? { ...result, stderr: `${result.stderr}${warning}\n` } : result;
