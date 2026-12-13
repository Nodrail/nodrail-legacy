// The connected workspace's id in `.nodrail/connect.json`, so a deny can
// name the exact command a verifier's job runs. Kept only when some gate
// needs evidence from one: every other project's file stays as it was.
import { join } from "node:path";
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { isUuid } from "../api.ts";
import { effectiveDocument, evidenceNeeds } from "./accountable.ts";
import { CONNECT_FILE, connectUrl } from "./connect.ts";
import { json } from "./hook-settings.ts";

type Connect = NonNullable<ProjectSetup["connect"]>;

/** Whether some gate needs evidence only a verifier's job can send. */
export const needsVerifier = (effective: string) =>
  evidenceNeeds(effectiveDocument(effective)).some(
    ({ need }) => need.authority === "externally-verified",
  );

/**
 * The workspace's id as `apply` last wrote it here, for this same workspace:
 * what a plan made offline or signed out goes on with.
 */
export function appliedWorkspaceId(root: string, connect: Connect) {
  const applied = json(join(root, CONNECT_FILE));
  const id = applied?.workspace_id;
  return applied?.url === connectUrl(connect) &&
    applied.workspace === connect.workspace &&
    typeof id === "string" &&
    isUuid(id)
    ? id
    : undefined;
}

/** The workspace's id, when a deny here would name it: see `submitRemedy`. */
export const workspaceIdFor = (
  { root, workspaceId }: { root: string; workspaceId?: string },
  { connect }: Pick<ProjectSetup, "connect">,
  effective: string,
) =>
  connect?.decide === "cloud" && needsVerifier(effective)
    ? (workspaceId ?? appliedWorkspaceId(root, connect))
    : undefined;
