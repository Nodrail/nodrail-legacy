import "server-only";
import type { RuntimeContext } from "@/server/db/context";
import { readRuntimeBinding } from "@/server/modules/runtime/identity";
import type { Holder } from "./holders";
import { shownRun } from "./refs";

/**
 * How a holder's run is named to the host: not at all, nor linked, when it
 * is another project's, whose runs a host enrolled for one project can't see.
 */
export async function namedTo(
  context: RuntimeContext,
  holder: Holder,
): Promise<{ run: string | null; url?: string }> {
  const project = context.enrollmentProjectId;
  if (project && holder.project_id !== project) return { run: null };
  return {
    run: shownRun(holder.run_key, holder.run_ref),
    ...(await consoleRun(context, holder)),
  };
}

/**
 * Where a person finds a run whose name isn't sent (shownRun): its page in
 * the console. One named by its branch is found by that, and one the
 * console has no record of yet has no page.
 */
async function consoleRun(
  context: RuntimeContext,
  { run_key, run_ref, run_id }: Holder,
): Promise<{ url?: string }> {
  if (!run_id || shownRun(run_key, run_ref) !== run_ref) return {};
  const origin = process.env.APP_ORIGIN?.replace(/\/+$/, "");
  if (!origin) return {};
  const { workspace, environment } = await readRuntimeBinding(context);
  const path = [workspace, environment].map(encodeURIComponent).join("/");
  return { url: `${origin}/app/${path}/activity/runs/${run_id}` };
}
