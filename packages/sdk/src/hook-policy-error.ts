import { z } from "zod";

/** The one 429: the calls one machine may make in a minute (RATE_LIMITED). */
const TOO_MANY = {
  code: "RATE_LIMITED",
  message:
    "Nodrail: this machine asked the control plane too many times in the last minute, so this connected call is blocked. Try it again in a minute.",
} as const;

const changedPolicy = z.object({
  error: z.object({
    code: z.enum(["RULE_CHANGED", "NOT_FOUND", "LIMIT_BUSY"]),
    message: z.string().min(1).max(1000),
  }),
});

/** What the control plane says of a call it refuses outright, for the agent to read. */
export async function policyRefusal(response: Response) {
  if (response.status === 429) return TOO_MANY;
  if (response.status !== 409 && response.status !== 404) return undefined;
  const result = changedPolicy.safeParse(
    await response.json().catch(() => null),
  );
  return result.data?.error;
}
