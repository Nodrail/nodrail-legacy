// The keys the workspace signs its access answers with, as the project's
// connection pins them: so that in an outage a file on this machine can't
// say for the control plane that a run was neither stopped nor paused.
// Only a policy that lets calls go ahead then (`unreachable: allow`) pins any.
import { compilePolicies, usesUnreachable } from "@nodrail/sdk/yaml";
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { z } from "zod";
import { sha256 } from "../project/lockfile.ts";
import { CONNECT_FILE } from "./connect.ts";
import type { SetupState } from "./state.ts";
import { readBytes } from "./steps.ts";

const pinnedIn = z.object({ signing_keys: z.array(z.string()).min(1) });

/** The keys the connection file pins now, whoever wrote it. */
export function pinsOnDisk(root: string) {
  const bytes = readBytes(root, CONNECT_FILE);
  if (!Buffer.isBuffer(bytes)) return null;
  try {
    const { signing_keys } = pinnedIn.parse(JSON.parse(bytes.toString("utf8")));
    return { pins: signing_keys, hash: sha256(bytes) };
  } catch {
    return null;
  }
}

/** Whether the project pins keys: its hosts go by the server, and may go on without it. */
export function pinsKeys(
  { connect }: Pick<ProjectSetup, "connect">,
  policy: string | null,
) {
  if (connect?.decide !== "cloud" || policy === null) return false;
  const compiled = compilePolicies([{ name: "effective.yaml", text: policy }]);
  return compiled.ok && usesUnreachable(compiled.document);
}

/**
 * The keys an earlier apply pinned, kept until the control plane says
 * otherwise. A file something else changed since is not taken for one.
 */
export function appliedPins(root: string, state: SetupState | null) {
  const found = pinsOnDisk(root);
  const wrote = Object.values(state?.hosts ?? {}).some(
    (host) => host?.files[CONNECT_FILE] === found?.hash,
  );
  return found && wrote ? found.pins : [];
}
