import "server-only";
import type { RuntimeContext } from "@/server/db/context";
import { readRuntimeBinding } from "@/server/modules/runtime/identity";
import type { Holder } from "./holders";
import { shownRun } from "./refs";

/**
 * Where a person finds a run whose name isn't sent (shownRun): its page in
 * the console. One named by its branch is found by that, and one the
 * console has no record of yet has no page.
 */
export async function consoleRun(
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
