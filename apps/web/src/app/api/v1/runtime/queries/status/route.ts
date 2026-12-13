import { runtimeQueryStatus } from "@/server/modules/steps/gate-query";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * `GET /queries/status` for a host's own credential: the count a gate's
 * requirement on a saved query reads, for the project the credential belongs
 * to. `policy:read`, which every host's credential has: it answers about one
 * requirement of the policy that scope already reads, and only with a count.
 */
export const GET = runtimeRoute("policy:read", (context, call) =>
  runtimeQueryStatus(
    context,
    Object.fromEntries(call.request.nextUrl.searchParams),
  ),
);
