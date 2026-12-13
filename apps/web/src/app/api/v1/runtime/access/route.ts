import { NextResponse, type NextRequest } from "next/server";
import { onlyShared } from "@/server/modules/keys";
import { z } from "zod";
import { hostRef, KEY_NAME, LIMIT_PER, signedRunRef } from "@nodrail/sdk";
import {
  idempotencyKey,
  policyDigest,
  runKeys,
  runtimeAgent,
} from "@/contracts/v1/runtime";
import {
  callsEnded,
  heartbeatEvents,
  matchedCalls,
  runKeyText,
  sessionRef,
  subagentRef,
} from "@/contracts/v1/coordination";
import { AppError, parseInput, type RuntimeContext } from "@/server/db/context";
import {
  checkTime,
  coordinateRun,
  takeTurn,
} from "@/server/modules/coordination";
import { admissionId } from "@/server/modules/runtime/admission";
import { runtimeCaller } from "@/server/modules/runtime/caller";
import { readRuntimeBinding } from "@/server/modules/runtime/identity";
import {
  pinnedRevision,
  requirePolicyOwnership,
} from "@/server/modules/runtime/policy-revision";
import { noteSession } from "@/server/modules/usage/sessions";
import { openSigningKey } from "@/server/modules/signing-keys";
import { runStop } from "@/server/modules/stops";
import { bearerToken } from "@/server/http/api";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * Only what ended is told, as a call's outcome: no call waits for leave to
 * start, so it may go on past the calls a minute that others have.
 */
const onlyEnds = ({ nextUrl: { searchParams } }: NextRequest) =>
  searchParams.has("ended") &&
  !searchParams.has("calls") &&
  searchParams.get("event") !== "PreToolUse";

/** The ids of the limits that count the call, as the hook names them. */
const countedUnder = ({ nextUrl }: NextRequest) =>
  nextUrl.searchParams.get("calls")?.split(",").filter(Boolean) ?? [];

/**
 * Only a call that asks to start has its hook waiting: what has ended still
 * gives its places back when that takes longer than the hook waited.
 */
const startTime = (request: NextRequest) =>
  request.nextUrl.searchParams.get("event") === "PreToolUse"
    ? checkTime(countedUnder(request).length > 0)
    : undefined;

export const GET = runtimeRoute("policy:read", answerAccess, {
  ends: onlyEnds,
  time: startTime,
  /** A call that run limits count takes its turn: its wait holds a connection. */
  turn: async (request, { workspaceId, environmentId, time }) => {
    const limits = countedUnder(request);
    if (!time || !limits.length) return undefined;
    const under = limits.map((id) => `${workspaceId}:${environmentId}:${id}`);
    return takeTurn(under, time);
  },
});

async function answerAccess(
  context: RuntimeContext,
  { request }: { request: NextRequest },
) {
  const requested = parseInput(
    runtimeAgent,
    request.nextUrl.searchParams.get("agent") ?? undefined,
  );
  const query = request.nextUrl.searchParams;
  const call = parseInput(
    idempotencyKey.optional(),
    query.get("call") ?? undefined,
  );
  const place = readPlace(query);
  const digest = parseInput(
    policyDigest.nullable(),
    query.get("policy_digest"),
  );
  if (context.enrollmentProjectId) {
    await requirePolicyOwnership(context);
    const revision = parseInput(policyDigest, query.get("workspace_revision"));
    if (!digest || !(await pinnedRevision(context, digest, revision)))
      throw new AppError(
        "NOT_FOUND",
        "This policy and workspace revision are not published for the enrolled project. Run nodrail plan.",
      );
  }
  // Before any stop or pause is read: what is signed is never younger.
  const signing =
    query.get("signed") === "1" ? await openSigningKey(context) : null;
  const caller = await runtimeCaller(context, requested);
  const { workspace, environment } = await readRuntimeBinding(context);
  const ran = await runAnswer(context, place, {
    call,
    digest,
    workspaceRevision: query.get("workspace_revision"),
    refused: caller.refusal !== null,
  });
  const signed = signing?.sign({
    workspace,
    environment,
    project: context.enrollmentProjectId ?? readProject(query),
    host: hostRef(bearerToken(request)),
    run: place.run === undefined ? undefined : signedRunRef(place.run),
    session: place.session,
    agent: requested,
    policy: digest,
    revision: query.get("workspace_revision"),
    answer: answerOf(caller.refusal, ran.run_stopped),
  });
  return NextResponse.json(
    {
      agent: caller.agent,
      ...(call ? { admission_id: admissionId(caller, call, digest) } : {}),
      paused: caller.refusal !== null,
      ...(caller.refusal
        ? { reason: caller.refusal, paused_agents: caller.pausedAgents }
        : {}),
      workspace,
      environment,
      project_id: context.enrollmentProjectId ?? null,
      ...ran,
      ...(signed ? { signed } : {}),
    },
    {
      headers: { "cache-control": "private, no-store", vary: "Authorization" },
    },
  );
}

/** What is signed of the run and agent: whichever holds the call. */
const answerOf = (refusal: string | null, stopped: unknown) =>
  stopped ? "stopped" : refusal ? "paused" : "clear";

/** The project of a credential enrolled for none, as its host says it. */
const readProject = (query: URLSearchParams) =>
  parseInput(z.uuid().nullable(), query.get("project"));

/**
 * The run's shared keys, sent as `key.<name>=<value>`: each name once, as
 * a declared key's name, and each value as the hook checks it. Anything
 * else is refused, never cut.
 */
function readKeys(query: URLSearchParams) {
  const keys: Record<string, string> = {};
  for (const [param, value] of query) {
    if (!param.startsWith("key.")) continue;
    const name = param.slice("key.".length);
    if (!KEY_NAME.test(name) || name in keys)
      throw new AppError("INVALID_INPUT", `${param} isn't a key's name.`);
    keys[name] = value;
  }
  return parseInput(runKeys, keys);
}

/**
 * A dispatch's brief fields that limits count by, sent as
 * `brief.<path>=<sha256 hex>`: each path once, as a limit names it. Only a
 * field the team already reports (`report: true`, unclassified) can be one,
 * and it is sent as the sha256 of its value rather than the value: a
 * digest, not a secret, as a short value's digest can be guessed.
 */
function readBrief(query: URLSearchParams) {
  const brief: Record<string, string> = {};
  for (const [param, value] of query) {
    if (!param.startsWith("brief.")) continue;
    if (!LIMIT_PER.test(param) || param.slice(6) in brief)
      throw new AppError("INVALID_INPUT", `${param} isn't a brief field.`);
    if (!/^[0-9a-f]{64}$/.test(value))
      throw new AppError("INVALID_INPUT", `${param} isn't a digest.`);
    brief[param.slice("brief.".length)] = value;
  }
  if (Object.keys(brief).length > 20)
    throw new AppError("INVALID_INPUT", "Too many brief fields.");
  return brief;
}

/**
 * The run and session a call belongs to, the hook event it is a heartbeat
 * for, and the run's shared keys: so measured usage joins the run and its
 * keys, its stop is told, and the session is kept among the active runs.
 */
function readPlace(query: URLSearchParams) {
  return {
    run: parseInput(runKeyText.optional(), query.get("run") ?? undefined),
    session: parseInput(
      sessionRef.optional(),
      query.get("session") ?? undefined,
    ),
    event: parseInput(
      z.enum(heartbeatEvents).optional(),
      query.get("event") ?? undefined,
    ),
    keys: readKeys(query),
    brief: readBrief(query),
    /** `resume=1`: a SessionStart that resumes the session in a new process. */
    resume:
      parseInput(
        z.literal("1").optional(),
        query.get("resume") ?? undefined,
      ) === "1",
    /** `dispatch=1`: the call starts a dispatch a limit counts. */
    dispatch:
      parseInput(
        z.literal("1").optional(),
        query.get("dispatch") ?? undefined,
      ) === "1",
    /** `calls=<id>,<id>`: the limits that count calls this one matches. */
    calls: parseInput(matchedCalls.optional(), query.get("calls") ?? undefined),
    subagent: parseInput(
      subagentRef.optional(),
      query.get("subagent") ?? undefined,
    ),
    ended: parseInput(callsEnded.optional(), query.get("ended") ?? undefined),
  };
}

/** What the answer says of the call's run: its stop, and its run limit. */
async function runAnswer(
  context: RuntimeContext,
  { run, session, keys: sent, ...beat }: ReturnType<typeof readPlace>,
  pinned: {
    call: string | undefined;
    digest: string | null;
    workspaceRevision: string | null;
    refused: boolean;
  },
) {
  const { call, ...admission } = pinned;
  const named = await onlyShared(context, sent);
  await context.time?.bound(context.manager);
  const keys =
    run && session
      ? await noteSession(context, { run, session, keys: named })
      : named;
  const stopped = run === undefined ? undefined : await runStop(context, run);
  // A stopped run, like a paused agent, is denied anyway: it takes no slot.
  const coordinated = await coordinateRun(
    context,
    run && session ? { ...beat, run, session, call, keys } : null,
    { ...admission, refused: admission.refused || !!stopped },
  );
  return {
    ...(stopped === undefined ? {} : { run_stopped: stopped }),
    ...coordinated,
  };
}
