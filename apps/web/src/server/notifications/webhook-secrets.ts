import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { sealing, type SealingState } from "@/server/security/sealing";

/**
 * A webhook's signing secret. The server must sign with it, so unlike a
 * token it can't be kept as a digest: it is sealed with AES-256-GCM under
 * the deployment's WEBHOOK_SECRETS_KEY, bound to its workspace and
 * endpoint, and only the delivery role may read the sealed text. A database
 * copy without the key holds no working secret. Without the key, no
 * endpoint can be added and none is delivered to.
 *
 * WEBHOOK_SECRETS_KEY is a key ring: comma-separated keys of 32 or more
 * characters. The first seals; every one opens what it sealed, found by
 * the key id in the sealed text (`v2:<key id>:<iv|tag|ciphertext>`). To
 * rotate, put a new key first and keep the old one after it until every
 * endpoint sealed with it has been replaced (deleted and added again).
 */

const sealed = sealing("WEBHOOK_SECRETS_KEY", "webhook-secrets");

/**
 * `missing`: WEBHOOK_SECRETS_KEY is unset, so webhooks are off. `invalid`:
 * it is set, but a key in it is too short; webhooks are off until it is
 * fixed, and nothing queued is given up on. `configured`: it can sign.
 */
export type WebhookKeyState = SealingState;

export const webhookKeyState = (): WebhookKeyState => sealed.state();

export const webhooksConfigured = () => webhookKeyState() === "configured";

/** `whsec_` and 32 random bytes: what an admin is shown once. */
export const newWebhookSecret = () =>
  `whsec_${randomBytes(32).toString("base64url")}`;

type Where = { workspaceId: string; endpointId: string };
const bound = ({ workspaceId, endpointId }: Where) =>
  `${workspaceId}:${endpointId}`;

export const sealSecret = (secret: string, where: Where) =>
  sealed.seal(secret, bound(where));

/** The secret, or an error: unknown format or key, tampered, or moved. */
export const openSecret = (text: string, where: Where) =>
  sealed.open(text, bound(where));

/**
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, keyed with the
 * secret exactly as shown, `whsec_` included.
 */
export function signatureHeader(secret: string, body: string, at: number) {
  const mac = createHmac("sha256", secret)
    .update(`${at}.${body}`)
    .digest("hex");
  return `t=${at},v1=${mac}`;
}
