// Asking the control plane to sign its answer to an access check, and
// reading the signature: only for a project that pins its workspace's keys
// and lets calls go ahead in an outage, where the answer is needed later.
import type { AccessReply } from "./access-reply.ts";
import type { Place } from "./access-check.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { Proof, Reach } from "./hook-unreachable.ts";
import {
  hostRef,
  provenAnswer,
  signedRunRef,
  type AnswerAbout,
} from "./signed-answer.ts";
import { thisMoment } from "./signed-reach.ts";

/** What a signed answer to this check must be about, and by whom. */
export type Proving = {
  about: AnswerAbout;
  pins: readonly string[];
  /** The uptime before the request: no answer is taken for younger than it is. */
  up: number;
};

/** Null when the check needs no signature: nothing is kept of it, or no key pinned. */
export function provable(
  { token }: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    agent,
    place,
    reach,
  }: { agent?: string; place: Place; reach: Reach | null },
): Proving | null {
  const { run, session } = place;
  if (!reach?.pins || !agent || !run || !session) return null;
  return {
    pins: reach.pins,
    up: thisMoment().up,
    about: {
      workspace: settings.workspace,
      environment: settings.environment,
      project: settings.project_id ?? null,
      host: hostRef(token),
      run: signedRunRef(run),
      session,
      agent,
      policy: settings.policy_digest,
      revision: settings.workspace_revision,
    },
  };
}

const unpinned = (key: string) =>
  `Nodrail: the control plane signs with key ${key}, which this project doesn't pin, so this connected call is blocked. If a workspace admin changed the key, run \`nodrail plan\`, check the key, then \`nodrail apply\`. If nobody did, something else may be answering for it.`;
const unfit =
  "Nodrail: the control plane's signed answer isn't about this call, or its signature is wrong, so this connected call is blocked. Retry; if it stays, run `nodrail plan`.";

/**
 * The signed answer to keep of a reply that says the run and agent go
 * ahead, or why the call is refused: signed by a key nobody pinned, or
 * saying something else than the reply does. Undefined
 * when the server signs nothing, as an older one: the call goes by its
 * reply, and nothing is kept for an outage.
 */
export function proofOf(
  { signed }: AccessReply,
  proving: Proving | null,
): Proof | { refused: string } | undefined {
  if (!proving || signed === undefined) return undefined;
  const { pins, about, up } = proving;
  const said = provenAnswer(signed, pins, about);
  if ("unproven" in said)
    return {
      refused: said.unproven === "unpinned" ? unpinned(said.key) : unfit,
    };
  if (said.answer !== "clear") return { refused: unfit };
  return { token: signed, session: about.session, up };
}
