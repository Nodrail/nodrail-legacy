/** A workspace's signing key, as its projects pin it: its public half. */
export type SigningKeyDto = {
  id: string;
  /** The first 16 hex digits of the public key's sha256: its name in messages. */
  fingerprint: string;
  /** The raw Ed25519 public key, base64url. */
  publicKey: string;
  /** `next` signs nothing until it is activated. */
  state: "signing" | "next";
  createdAt: string;
  activatedAt: string | null;
};

export type SigningKeyListDto = {
  /** False when the deployment has no SIGNING_SECRETS_KEY: nothing is signed. */
  configured: boolean;
  keys: SigningKeyDto[];
};
