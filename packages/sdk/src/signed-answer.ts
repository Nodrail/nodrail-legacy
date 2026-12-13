// The control plane's signed word on one run: that, when it answered, the
// run was neither stopped nor its agent paused, or that it was. A project
// that pins its workspace's keys (`signing_keys` in .nodrail/connect.json)
// lets a call go ahead in an outage only on one of these, so a local file
// can't say it for the server.
//
// A compact JWS (RFC 7515) signed with Ed25519 (`EdDSA`, RFC 8037), by
// Node's own crypto. It says what it is about in full, so one made for
// another workspace, project, environment, host, run, session, agent or
// policy says nothing of this call.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { z } from "zod";

/** How long a clear answer stands in for one the hook can't get. */
export const STOP_GRACE_MS = 30_000;

const TYPE = "nodrail-access+jwt";
const MAX_LENGTH = 4_000;

/** The raw 32-byte Ed25519 public key, base64url: what a project pins. */
export const signingKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The key that signs, and the one that takes over next. */
export const MAX_SIGNING_KEYS = 2;

/** A key's name in what it signs and in messages: its fingerprint. */
export const signingKeyId = (publicKey: string) =>
  createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("hex")
    .slice(0, 16);

/**
 * The host installation an answer is for, as both sides know it: by the
 * credential the request was made with, which is never in the answer.
 */
export const hostRef = (credential: string) =>
  createHash("sha256")
    .update(`nodrail-host\n${credential}`)
    .digest("hex")
    .slice(0, 32);

/** The run's name as an answer carries it: hashed, as a branch may say things. */
export const signedRunRef = (run: string) =>
  createHash("sha256").update(run).digest("hex").slice(0, 32);

const about = z.strictObject({
  workspace: z.string(),
  environment: z.string(),
  /** The project the host is enrolled for, if it is for one. */
  project: z.string().nullable(),
  host: z.string(),
  run: z.string(),
  session: z.string(),
  agent: z.string(),
  policy: z.string(),
  revision: z.string(),
});
/** What an answer is about: every part must be the call's own. */
export type AnswerAbout = z.infer<typeof about>;

const claims = about.extend({
  answer: z.enum(["clear", "stopped", "paused"]),
  /** When the server began to look, and when its word ends (RFC 7519). */
  iat: z.number().positive(),
  exp: z.number().positive(),
});
export type SignedAnswer = z.infer<typeof claims>;

const header = z.strictObject({
  alg: z.literal("EdDSA"),
  typ: z.literal(TYPE),
  kid: z.string(),
});

const encoded = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const decoded = (text: string): unknown =>
  JSON.parse(Buffer.from(text, "base64url").toString("utf8"));

/** Signs what the server said at `at`, with its PKCS #8 private key (DER). */
export function signAnswer(
  said: AnswerAbout & { answer: SignedAnswer["answer"]; at: Date },
  key: { publicKey: string; privateKey: Buffer },
) {
  const { at, ...rest } = said;
  const iat = at.getTime() / 1000;
  const signed = [
    encoded({ alg: "EdDSA", typ: TYPE, kid: signingKeyId(key.publicKey) }),
    encoded({ ...rest, iat, exp: iat + STOP_GRACE_MS / 1000 }),
  ].join(".");
  const privateKey = createPrivateKey({
    key: key.privateKey,
    format: "der",
    type: "pkcs8",
  });
  const signature = sign(null, Buffer.from(signed), privateKey);
  return `${signed}.${signature.toString("base64url")}`;
}

/** Why an answer isn't taken: signed by a key nobody pinned, or not so. */
export type Unproven =
  { unproven: "unpinned"; key: string } | { unproven: "invalid" };

const INVALID: Unproven = { unproven: "invalid" };

/** The public key as Node's crypto reads it. */
const publicKeyOf = (raw: string) =>
  createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: raw },
    format: "jwk",
  });

/**
 * What a signed answer says, if one of `pins` signed it and every part of
 * it is about `expected`. Says nothing of its age: the caller has the clock.
 */
export function provenAnswer(
  token: string,
  pins: readonly string[],
  expected: AnswerAbout,
): SignedAnswer | Unproven {
  const [head, body, signature, ...more] = token.split(".");
  if (!head || !body || !signature || more.length || token.length > MAX_LENGTH)
    return INVALID;
  try {
    const named = header.safeParse(decoded(head));
    if (!named.success) return INVALID;
    const { kid } = named.data;
    const pin = pins.find((each) => signingKeyId(each) === kid);
    if (!pin)
      return /^[0-9a-f]{16}$/.test(kid)
        ? { unproven: "unpinned", key: kid }
        : INVALID;
    const bytes = Buffer.from(`${head}.${body}`);
    if (
      !verify(
        null,
        bytes,
        publicKeyOf(pin),
        Buffer.from(signature, "base64url"),
      )
    )
      return INVALID;
    const said = claims.parse(decoded(body));
    return Object.entries(expected).every(
      ([part, value]) => said[part as keyof AnswerAbout] === value,
    )
      ? said
      : INVALID;
  } catch {
    return INVALID;
  }
}
