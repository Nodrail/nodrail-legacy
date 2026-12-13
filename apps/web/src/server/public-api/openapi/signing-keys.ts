import { z } from "zod";
import { environmentQuery } from "@/contracts/v1/public-api";
import { operation } from "./operation";

// The keys a workspace's access answers are signed with, which a project
// pins in .nodrail/connect.json so an outage can't be used to forge one.

const at = z.iso.datetime();
const settings = { management: "workspace:settings" } as const;

const result = z.object({
  configured: z
    .boolean()
    .describe(
      "False when the deployment has no SIGNING_SECRETS_KEY: it signs nothing",
    ),
  keys: z
    .array(
      z.object({
        id: z.uuid(),
        fingerprint: z
          .string()
          .describe("The first 16 hex digits of the public key's sha256"),
        public_key: z.string().describe("Raw Ed25519 public key, base64url"),
        state: z
          .enum(["signing", "next"])
          .describe("`next` signs nothing until it is activated"),
        created_at: at,
        activated_at: at.nullable(),
      }),
    )
    .describe("The key that signs, then the next one if there is one"),
});

export const signingKeyOperations = [
  operation("get", "/signing-keys", "List the keys a project pins", {
    auth: { management: "read" },
    query: environmentQuery,
    result,
  }),
  operation("post", "/signing-keys", "Make the next signing key", {
    auth: settings,
    query: environmentQuery,
    body: z.unknown(),
    result,
    errors: {
      "409": "ALREADY_EXISTS: a next key is already there",
      "422": "INVALID_INPUT: the deployment has no SIGNING_SECRETS_KEY",
    },
  }),
  operation(
    "post",
    "/signing-keys/{id}/activate",
    "Sign with the next key, and retire the one before it",
    {
      auth: settings,
      query: environmentQuery,
      body: z.unknown(),
      result,
      errors: {
        "422": "INVALID_INPUT: SIGNING_SECRETS_KEY no longer opens the key",
      },
    },
  ),
  operation("delete", "/signing-keys/{id}", "Give up the next signing key", {
    auth: settings,
    query: environmentQuery,
    result,
  }),
];
