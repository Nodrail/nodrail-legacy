import { recordUnanswered } from "@/server/modules/reporting/unanswered";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * The calls a connected hook let by while this server couldn't answer
 * (`run.unanswered`). The same scopes as a step, so every existing
 * credential can tell them; a record only, which nothing decides from.
 */
export const POST = runtimeRoute(
  ["decisions:write", "actions:submit"],
  (context, call) => recordUnanswered(context, call.body),
);
