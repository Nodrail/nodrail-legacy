import { compilePolicies } from "@nodrail/sdk/yaml";
import type { LiveRules, NodrailApi } from "../api.ts";
import { neededFeatures } from "./server-features/index.ts";

/**
 * Why this control plane can't be given the effective policy, or null: it
 * uses something the server must decide itself and the server doesn't list
 * in its `features`, or reads something that never reaches a server. Publishing it anyway would leave the hosts the server
 * decides for with a gate it can't read.
 */
export async function unservedFeature(
  yaml: string,
  live: () => Promise<Pick<LiveRules, "features">>,
): Promise<string | null> {
  const compiled = compilePolicies([{ name: "effective.yaml", text: yaml }]);
  if (!compiled.ok) return null;
  const needed = neededFeatures(compiled.document);
  // The server is asked only when the policy needs something of it.
  if (!needed.length) return null;
  const listed = new Set((await live()).features ?? []);
  for (const each of needed) {
    const said = listed.has(each.feature)
      ? each.problem?.(compiled.document)
      : each.refusal;
    if (said) return said;
  }
  return null;
}

/** Who signs in and the live rules, or why this server can't take the policy. */
export async function whoAndLive(
  api: NodrailApi,
  workspace: string,
  yaml: string,
): Promise<
  | { problem: string }
  | { me: Awaited<ReturnType<NodrailApi["me"]>>; live: LiveRules }
> {
  const me = await api.me();
  if (me.workspace.slug !== workspace)
    return {
      problem: `Sign in with access to workspace ${workspace} at ${api.url}.`,
    };
  const live = await api.liveRules();
  const unserved = await unservedFeature(yaml, async () => live);
  return unserved ? { problem: unserved } : { me, live };
}
