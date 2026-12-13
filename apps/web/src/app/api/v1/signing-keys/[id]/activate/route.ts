import { environmentQuery } from "@/contracts/v1/public-api";
import { activateSigningKey } from "@/server/modules/signing-keys";
import { publicRoute } from "@/server/public-api/route";

/** The next key signs from now on; the one before it is retired. */
export const POST = publicRoute<{ id: string }>(
  { scope: "workspace:settings", access: "write", query: environmentQuery },
  (context, call) => activateSigningKey(context, call.params.id),
);
