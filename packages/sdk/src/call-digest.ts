// The digests a call is compared and joined by.
import { fingerprint, type ActionDescriptor } from "./protocol.ts";

/**
 * The digest of the call as described: its tool, operation, resource and
 * the parameters that say what it does, never the host's wording around
 * them. Loop guards compare it, so a repeat is caught when the agent
 * rewords a Bash call's `description` or changes its `timeout`; null when
 * it can't be taken. Cloud compares the descriptor's digest the same way.
 */
export function callDigest(action: ActionDescriptor) {
  try {
    const { tool, operation, resource, params } = action;
    return fingerprint({ tool, operation, resource, params });
  } catch {
    return null;
  }
}

/**
 * The digest of a call's exact input, the same one a mediated connector
 * gives the call, which joins a budget reservation to it; null when it
 * can't be taken.
 */
export function inputDigest(input: unknown) {
  try {
    return fingerprint(input ?? null);
  } catch {
    return null;
  }
}
