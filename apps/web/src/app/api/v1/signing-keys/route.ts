import { environmentQuery } from "@/contracts/v1/public-api";
import {
  listSigningKeys,
  prepareSigningKey,
} from "@/server/modules/signing-keys";
import { publicRoute } from "@/server/public-api/route";

/** The keys a project pins; a write, as the first is made when asked for. */
export const GET = publicRoute(
  { scope: "read", access: "write", query: environmentQuery },
  (context) => listSigningKeys(context),
);

/** Makes the key that takes over next. */
export const POST = publicRoute(
  { scope: "workspace:settings", access: "write", query: environmentQuery },
  (context) => prepareSigningKey(context),
);
