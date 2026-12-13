import "server-only";
import { generateKeyPairSync } from "node:crypto";
import { sealing } from "@/server/security/sealing";

/**
 * The private half of a workspace's signing key, sealed under the
 * deployment's SIGNING_SECRETS_KEY (a key ring, as WEBHOOK_SECRETS_KEY is)
 * and bound to its workspace and key. Without the variable nothing is
 * signed: hosts go by live answers as before, and an outage holds the
 * calls of the projects that pin a key.
 */
const sealed = sealing("SIGNING_SECRETS_KEY", "signing-keys");

export const signingState = sealed.state;
export const signingConfigured = () => signingState() === "configured";

type Where = { workspaceId: string; id: string };
const bound = ({ workspaceId, id }: Where) => `${workspaceId}:${id}`;

/** A new Ed25519 key, its private half sealed at once. */
export function newSigningKey(where: Where) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const secret = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    secretSealed: sealed.seal(secret.toString("base64url"), bound(where)),
  };
}

/** The private half (PKCS #8, DER), or an error that never holds it. */
export const openPrivateKey = (text: string, where: Where) =>
  Buffer.from(sealed.open(text, bound(where)), "base64url");
