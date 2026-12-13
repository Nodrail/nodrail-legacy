import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where the test hooks report or connect: nothing listens there. */
export const HOOK_DESTINATION = {
  url: "http://127.0.0.1:9",
  credential: { fromEnv: "HOST_TOKEN" },
};

const digestOf = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/**
 * The `.nodrail/connect.json` a hook reads in `root`: with `enforce`, a
 * project connected to the control plane (`decide: cloud`) with its
 * manifest and lock pinning `policy`; without, reporting only. With
 * `signingKeys`, those are the workspace's pinned keys. Its path.
 */
export function writeHookConnection(
  root: string,
  policy: string,
  enforce?: "on" | "watch",
  signingKeys?: readonly string[],
) {
  const folder = join(root, ".nodrail");
  mkdirSync(folder);
  const file = join(folder, "connect.json");
  if (!enforce) {
    writeFileSync(file, JSON.stringify(HOOK_DESTINATION));
    return file;
  }
  const connect = {
    ...HOOK_DESTINATION,
    decide: "cloud",
    enforce,
    workspace: "example",
    environment: "dev",
  };
  const manifest = JSON.stringify({ connect });
  const revision = "a".repeat(64);
  writeFileSync(join(root, "nodrail.yaml"), manifest);
  writeFileSync(
    join(root, "nodrail.lock.yaml"),
    JSON.stringify({
      manifest: { sha256: digestOf(manifest) },
      effective: { sha256: digestOf(policy) },
      workspace: { sha256: revision },
    }),
  );
  writeFileSync(
    file,
    JSON.stringify({
      ...connect,
      lock: "../nodrail.lock.yaml",
      workspace_revision: revision,
      policy_digest: digestOf(policy),
      ...(signingKeys ? { signing_keys: signingKeys } : {}),
    }),
  );
  return file;
}
