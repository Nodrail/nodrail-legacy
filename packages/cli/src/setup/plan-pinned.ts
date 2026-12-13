// The keys the control plane signs with now, which plan and apply ask it
// for, and what they say of a key that changed.
import { signingKeyId } from "@nodrail/sdk";
import { ApiError } from "../api.ts";
import type { SigningKey } from "../api-types.ts";
import type { Command } from "../context.ts";
import { describeFailure } from "../io.ts";
import { connectUrl } from "./connect.ts";
import { connectedApi } from "./connect-policy.ts";
import type { Check, SetupPlan } from "./plan.ts";
import { pinsOnDisk } from "./signing-pins.ts";

const NAME = "signing keys";
const named = (keys: readonly string[]) => keys.map(signingKeyId).join(", ");

const described = (keys: readonly SigningKey[]) =>
  keys
    .map(({ public_key: key, state }) =>
      state === "signing"
        ? `${signingKeyId(key)} (signs now)`
        : `${signingKeyId(key)} (signs next)`,
    )
    .join(" and ");

/** What plan says of the pins: plainly, when one pinned before goes. */
function pinsCheck(
  before: readonly string[],
  keys: readonly SigningKey[],
  origin: string,
): Check {
  const now = keys.map(({ public_key }) => public_key);
  const gone = before.filter((key) => !now.includes(key));
  const fresh = now.filter((key) => !before.includes(key));
  const pins = `${origin} signs its answers with ${described(keys)}`;
  if (!before.length)
    return { name: NAME, ok: true, detail: `Apply pins: ${pins}.` };
  if (!gone.length && !fresh.length)
    return { name: NAME, ok: true, detail: `Pinned: ${pins}.` };
  const signer = keys.find(({ state }) => state === "signing")?.public_key;
  // The one that signs was pinned: an ordinary step of a change of keys.
  if (signer !== undefined && before.includes(signer))
    return {
      name: NAME,
      ok: true,
      detail: `Apply changes the pinned keys from ${named(before)}: ${pins}.`,
    };
  const lines = [
    `KEY CHANGED: ${pins}, which this project never pinned.`,
    `  It pins ${named(before)}. Ask a workspace admin whether they changed it (Activity says who and when) before you apply.`,
  ];
  return {
    name: NAME,
    ok: true,
    unverified: true,
    detail: lines.join(" "),
    lines,
  };
}

/** When the control plane signs nothing: what that leaves open. */
function unsignedCheck(before: readonly string[], origin: string): Check {
  return {
    name: NAME,
    ok: true,
    unverified: true,
    detail: before.length
      ? `${origin} signs nothing now. The pinned ${named(before)} stays, and every connected call waits for the control plane in an outage.`
      : `${origin} signs nothing: it is older, or has no SIGNING_SECRETS_KEY. In an outage, a file on this machine says when the run was last clear, and code the agent runs could write it.`,
  };
}

/**
 * The keys the control plane signs with now, and what plan says of them;
 * null when nothing here pins any, or nobody is signed in to ask.
 */
export async function askedPins(
  { io }: Pick<Command, "io">,
  { connect, pinsKeys }: SetupPlan,
  root: string,
): Promise<{ check: Check; pins?: string[] } | null> {
  if (!pinsKeys) return null;
  const before = pinsOnDisk(root)?.pins ?? [];
  const origin = connectUrl(connect!);
  try {
    const api = await connectedApi(connect!, io);
    // The live policy's check says what to do about it.
    if (!api) return null;
    const { configured, keys } = await api.signingKeys();
    if (!configured || !keys.length)
      return { check: unsignedCheck(before, origin) };
    return {
      check: pinsCheck(before, keys, origin),
      pins: keys.map(({ public_key }) => public_key),
    };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404)
      return { check: unsignedCheck(before, origin) };
    const detail = `${origin}'s signing keys couldn't be read: ${describeFailure(error)}`;
    return { check: { name: NAME, ok: false, detail } };
  }
}
