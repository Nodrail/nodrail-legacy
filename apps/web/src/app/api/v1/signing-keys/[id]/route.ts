import { environmentQuery } from "@/contracts/v1/public-api";
import { dropSigningKey } from "@/server/modules/signing-keys";
import { publicRoute } from "@/server/public-api/route";

/** Gives up the next key, before it ever signs. */
export const DELETE = publicRoute<{ id: string }>(
  { scope: "workspace:settings", access: "write", query: environmentQuery },
  (context, call) => dropSigningKey(context, call.params.id),
);
