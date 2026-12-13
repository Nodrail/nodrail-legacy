import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

/**
 * Sealing what the server must use again, so can't keep as a digest, with
 * AES-256-GCM under a key from its environment. A database copy without
 * the key holds nothing that works.
 *
 * The variable is a key ring: comma-separated keys of 32 or more
 * characters. The first seals; every one opens what it sealed, found by
 * the key id in the sealed text (`v2:<key id>:<iv|tag|ciphertext>`).
 * `purpose` keeps two rings apart even when they are given the same key,
 * and `bound` is what a sealed text belongs to: moved, it doesn't open.
 */

const VERSION = "v2";
const MIN_KEY_LENGTH = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

type Key = { id: string; key: Buffer };

/**
 * `missing`: the variable is unset. `invalid`: it is set, but a key in it
 * is too short, so none of it is used. `configured`: it seals and opens.
 */
export type SealingState = "configured" | "missing" | "invalid";

export function sealing(variable: string, purpose: string) {
  const texts = () =>
    (process.env[variable] ?? "")
      .split(",")
      .map((text) => text.trim())
      .filter(Boolean);

  const state = (): SealingState => {
    const keys = texts();
    if (!keys.length) return "missing";
    return keys.every((text) => text.length >= MIN_KEY_LENGTH)
      ? "configured"
      : "invalid";
  };

  /** The sealing key first; empty when not configured. */
  const ring = (): Key[] =>
    // A short key anywhere means the ring is wrong: seal nothing with it.
    state() !== "configured"
      ? []
      : texts().map((text) => {
          const key = createHash("sha256")
            .update(`nodrail:${purpose}:${text}`)
            .digest();
          const id = createHash("sha256")
            .update(key)
            .update(`nodrail:${purpose}:key-id`)
            .digest("hex")
            .slice(0, 8);
          return { id, key };
        });

  return {
    state,
    seal(secret: string, bound: string) {
      const [first] = ring();
      if (!first) throw new Error(`${variable} is not set`);
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", first.key, iv, {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(Buffer.from(bound));
      const sealed = Buffer.concat([
        cipher.update(secret, "utf8"),
        cipher.final(),
      ]);
      const body = Buffer.concat([iv, cipher.getAuthTag(), sealed]);
      return `${VERSION}:${first.id}:${body.toString("base64url")}`;
    },
    /** The secret, or an error: unknown format or key, tampered, or moved. */
    open(sealed: string, bound: string) {
      const [version, id, text] = sealed.split(":");
      if (version !== VERSION || !text)
        throw new Error("Unknown sealed secret");
      const opening = ring().find((key) => key.id === id);
      if (!opening) throw new Error(`No key in ${variable} opens this`);
      const raw = Buffer.from(text, "base64url");
      if (raw.length < IV_BYTES + TAG_BYTES)
        throw new Error("Truncated secret");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        opening.key,
        raw.subarray(0, IV_BYTES),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAAD(Buffer.from(bound));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([
        decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
