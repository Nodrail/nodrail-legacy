// What `nodrail apply` writes besides the host's own files: what the
// project needs whatever the host.
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { jobWorkflows } from "../jobs/workflow.ts";
import { VERSION } from "../version.ts";
import { connectFile } from "./connect.ts";
import type { Revision } from "./status.ts";
import { byPath, type DesiredFile } from "./team-files.ts";

/**
 * The host's files, and what the project needs whatever the host: the
 * connection, and each `runs_on: github-actions` job's workflow, written
 * by this nodrail's version.
 */
export function setupFiles(
  files: DesiredFile[],
  setup: Pick<ProjectSetup, "connect" | "id" | "jobs" | "tested">,
  revision: Revision,
  {
    locked,
    workspaceId,
    pins,
  }: { locked: boolean; workspaceId?: string; pins: readonly string[] },
) {
  // Without a locked policy there is none to write, nor jobs to run.
  if (!locked)
    return files.filter((file) => !file.path.startsWith(".nodrail/"));
  const connection = connectFile(setup.connect, revision, {
    projectId: setup.id ?? undefined,
    pins,
    workspaceId,
  });
  const project = [
    ...(connection ? [connection] : []),
    ...jobWorkflows(setup, VERSION),
  ];
  return project.length ? [...files, ...project].sort(byPath) : files;
}
