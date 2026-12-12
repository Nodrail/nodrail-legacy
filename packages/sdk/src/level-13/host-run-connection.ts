import type { ConnectionSpec } from "../connections.ts";

/**
 * Whether the host itself connects to a remote connection and signs in to
 * it (`sign_in: host`), in place of Nodrail carrying its messages.
 */
export const usesHostRunConnection = (spec: ConnectionSpec): boolean =>
  spec.sign_in === "host";
