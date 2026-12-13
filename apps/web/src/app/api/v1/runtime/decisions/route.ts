import { deliverSoon } from "@/server/notifications/deliver-soon";
import { webhooksQueued } from "@/server/notifications/webhook-events";
import { recordHostDecisions } from "@/server/modules/runtime/host-decisions";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * Calls the hook decided on its host (`decisions:write`), recorded in
 * their runs and Activity as Cloud's own are. Cloud never decides them
 * again: no permit or budget reservation comes from here.
 */
export const POST = runtimeRoute("decisions:write", async (context, call) => {
  const recorded = await recordHostDecisions(context, call.body, call.asked);
  // A gate or budget that held a call can queue webhook events.
  if (webhooksQueued(context)) deliverSoon();
  return recorded;
});
