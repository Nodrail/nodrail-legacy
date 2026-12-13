import { generateKeyPairSync } from "node:crypto";

/** A workspace's key, as the control plane keeps it and a project pins it. */
export function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }),
  };
}
export type KeyPair = ReturnType<typeof keyPair>;
