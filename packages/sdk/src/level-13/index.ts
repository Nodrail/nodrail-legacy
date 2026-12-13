// Engine level 13: each meaning it adds has a file here that says whether a
// policy or a connection uses it, so its lock asks for the level and an
// older engine refuses the policy instead of reading it as something looser.
// A file that says `false` is a meaning this engine doesn't have: its syntax
// is refused when it compiles, so nothing can use it.
import type { PolicyDocument } from "../policies.ts";
import { usesSharedWait } from "./shared-wait.ts";
import { usesVerifiedHistory } from "./verified-history.ts";

export { SHARED_ENGINE_LEVEL } from "./level.ts";
export { usesHostRunConnection } from "./host-run-connection.ts";
export { usesSharedWait, usesVerifiedHistory };

/** Whether a policy says something only engine level 13 reads. */
export const usesLevel13 = (document: PolicyDocument) =>
  usesVerifiedHistory(document) || usesSharedWait(document);
