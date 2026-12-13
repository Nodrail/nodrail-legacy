import { ACCESS_SIGNED_FEATURE } from "@nodrail/sdk/protocol";
import { signingConfigured } from "@/server/modules/signing-keys/sealed";
import type { PendingFeature } from "./pending-feature";

export const accessSigned: PendingFeature = {
  name: ACCESS_SIGNED_FEATURE,
  /** Only with a key to open the workspaces' own: without it, nothing is signed. */
  get served() {
    return signingConfigured();
  },
};
