// What the hook does when the control plane can't answer, for a policy
// with an entry marked `unreachable: allow` (unreachable-entries.ts). A
// policy without one blocks every connected call it can't get answered, as
// it always has, and none of this is read or written.
//
// Facts are kept in one small file under ~/.nodrail/reach, per control
// plane, which the setup guard keeps agents' commands from writing. Every
// change is made under a lock, so hooks running side by side lose none.
// - the breaker: "unanswered until T", T at most BREAKER_MS ahead. Set by a
//   request that couldn't connect, or an access check that timed out.
//   While it holds, requests are still sent, with a shorter time limit:
//   a control plane that answers always says whether a run is stopped.
// - when the control plane last said a run and its agent were neither
//   stopped nor paused, and when it last said they were. Stops and pauses
//   can't be marked `allow`: without an answer, a call goes ahead only
//   within STOP_GRACE_MS of a "neither" answer, and only when no stop or
//   pause was said since, so a stop or pause given while the network is
//   cut holds every call once the grace is over. A stored time ahead of
//   now, or older than the grace, says nothing.
// These are local files: code the agent runs, outside the hook's sight, can
// rewrite them during an outage. A project that pins its workspace's keys
// takes only the control plane's signed "neither" (signed-reach.ts), so a
// forged time says nothing there (docs/security-model.md).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { withProcessLock } from "./local-lock.ts";
import type { PolicyDocument } from "./policies.ts";
import { replaceFile } from "./replace-file.ts";
import { STOP_GRACE_MS, type AnswerAbout } from "./signed-answer.ts";
import {
  keptAnswer,
  standingOf,
  thisMoment,
  type KeptAnswer,
  type Moment,
} from "./signed-reach.ts";
import { usesUnreachable } from "./unreachable-entries.ts";

/** How long a run's last "neither stopped nor paused" answer stands in for one. */
export { STOP_GRACE_MS };

/** How long one request that couldn't connect keeps the breaker open. */
export const BREAKER_MS = 10_000;
/** The time limit of each request while the breaker is open. */
export const OPEN_TIMEOUT_MS = 300;
/** How long a change to the file waits for another hook's. */
const LOCK_WAIT_MS = 1_000;
/** A clear answer this recent isn't written again: one write per second at most. */
const REWRITE_MS = 1_000;

/** A request the control plane didn't answer: it was unreachable or failed. */
export class Unanswered extends Error {
  /** It ran out of time, or the server was busy with the same limit. */
  readonly because?: "timeout" | "busy";
  constructor(why: string, because?: "timeout" | "busy") {
    super(`the control plane didn't answer (${why})`);
    this.name = "Unanswered";
    this.because = because;
  }
}

/** Whether a server error says another change was in the way: it is up. */
async function saysBusy(response: Response) {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: unknown };
  } | null;
  return body?.error?.code === "BUSY";
}

const stored = z.object({
  until: z.number().optional(),
  clear: z.record(z.string(), z.number()).default({}),
  /** When it last said a run and agent were stopped or paused. */
  stopped: z.record(z.string(), z.number()).default({}),
  /** With pinned keys, in place of `clear`: the signed answers, by session. */
  signed: z.record(z.string(), keptAnswer).default({}),
});
type Stored = z.infer<typeof stored>;

/** The hook's knowledge of one control plane being reachable. */
export type Reach = {
  /** The policy, whose entries say what goes ahead unanswered. */
  document: PolicyDocument;
  /** Whether the breaker holds: requests get a shorter time limit. */
  open(): boolean;
  /** A request couldn't connect: the breaker opens. */
  unanswered(): void;
  /** A request was answered: the breaker closes. */
  answered(): void;
  /**
   * The control plane said the run and agent `ref` names go ahead, or that
   * they don't. False when that couldn't be kept: the lock stayed busy, so
   * nothing is taken as clear for `ref` (a stop that couldn't be kept removes
   * the file, so nothing is for any run).
   */
  told(ref: string, clear: boolean, proof?: Proof): boolean;
  /**
   * Whether it said `ref` goes ahead within the grace: `clear`, `none`, or
   * `apart` when the clocks differ too much to tell. With pinned keys, only
   * a signed answer about exactly `about` says so.
   */
  standing(ref: string, about?: AnswerAbout): "clear" | "apart" | "none";
  /** The keys the project pins; null for one that pins none. */
  pins: readonly string[] | null;
};

/** The signed answer that says a run and agent go ahead. */
export type Proof = { token: string; session: string; asked: Moment };

/** The file for the control plane at `url`. */
export const reachFile = (home: string, url: string) =>
  join(
    home,
    ".nodrail",
    "reach",
    `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`,
  );

/** The run and agent a stop or pause answer is about, hashed. */
export const reachRef = (run: string | undefined, agent: string) =>
  createHash("sha256")
    .update(`${run ?? ""}\n${agent}`)
    .digest("hex")
    .slice(0, 32);

const EMPTY: Stored = { clear: {}, stopped: {}, signed: {} };

/** A session of a run and agent, as signed answers are kept by. */
const sessionRefOf = (ref: string, session: string) => `${ref}:${session}`;

function read(file: string): Stored {
  try {
    return stored.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return EMPTY;
  }
}

/** Written whole, or not at all: a reader never sees half a file. */
function write(file: string, value: Stored) {
  const temporary = `${file}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  try {
    replaceFile(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Changes the file under its lock, so a change another hook makes at the
 * same time is never overwritten. False when it couldn't be made: the lock
 * stayed busy past its wait. A change dropped that way only ever fails
 * closed (an answer not kept is a call blocked in an outage).
 */
function change(file: string, edit: (known: Stored) => Stored | null) {
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    withProcessLock(
      `${file}.lock`,
      () => {
        const next = edit(read(file));
        if (next) write(file, next);
      },
      undefined,
      { wait: LOCK_WAIT_MS },
    );
    return true;
  } catch {
    return false;
  }
}

/** Only what can still say something: answers within the grace. */
function current(answers: Record<string, number>, now: number) {
  return Object.fromEntries(
    Object.entries(answers).filter(
      ([, at]) => at <= now && now - at <= STOP_GRACE_MS,
    ),
  );
}

/** What is kept at `now`: the breaker as given, and answers within the grace. */
const kept = (known: Stored, now: number, until?: number): Stored => ({
  ...(until === undefined ? {} : { until }),
  clear: current(known.clear, now),
  stopped: current(known.stopped, now),
  signed: Object.fromEntries(
    Object.entries(known.signed).filter(
      ([, { at }]) => at <= now && now - at <= STOP_GRACE_MS,
    ),
  ),
});

/** Whether the breaker in `file` holds at `at`: never past BREAKER_MS ahead. */
function holds(file: string, at: number) {
  const { until } = read(file);
  return until !== undefined && until > at && until - at <= BREAKER_MS;
}

/**
 * Whether the breaker for the control plane at `url` holds. Only a policy
 * with an entry marked `unreachable: allow` ever opens it. The policy
 * fetch, which comes before the policy is read, skips asking only then:
 * the cache it falls back on is the policy the lock pins.
 */
export const breakerHolds = (home: string, url: string, at = Date.now()) =>
  holds(reachFile(home, url), at);

/**
 * The reach of a connected policy that has an entry marked `unreachable:
 * allow`; null for any other, which blocks every call it can't get
 * answered.
 */
export function reachOf(
  document: PolicyDocument,
  where: { home: string; url: string } | null,
  now: () => number = Date.now,
  pins: readonly string[] | null = null,
): Reach | null {
  if (!where || !usesUnreachable(document)) return null;
  const file = reachFile(where.home, where.url);
  return {
    document,
    pins,
    open: () => holds(file, now()),
    // Each change reads the time under the lock: a time read before it
    // could be older than an answer another hook kept while it waited.
    unanswered() {
      change(file, (known) => {
        const at = now();
        return kept(known, at, at + BREAKER_MS);
      });
    },
    answered() {
      if (read(file).until === undefined) return;
      change(file, (known) => kept(known, now()));
    },
    told(ref, clear, proof) {
      // Unsigned, it says nothing for later where keys are pinned.
      if (clear && pins && !proof) return true;
      if (clear && writtenNow(read(file), { ref, proof, now: now() }))
        return true;
      const saved = change(file, (known) => {
        const at = now();
        return toldAt(kept(known, at, known.until), { ref, clear, proof, at });
      });
      // A stop or pause that couldn't be kept: nothing is taken as clear.
      if (!saved && !clear) rmSync(file, { force: true });
      return saved;
    },
    standing(ref, about) {
      const known = read(file);
      const stopped = known.stopped[ref];
      if (!pins) {
        const at = known.clear[ref];
        const time = now();
        const clear =
          at !== undefined && at <= time && time - at <= STOP_GRACE_MS;
        return clear && (stopped === undefined || stopped < at)
          ? "clear"
          : "none";
      }
      if (!about) return "none";
      const answer = known.signed[sessionRefOf(ref, about.session)];
      if (answer && stopped !== undefined && stopped >= answer.at)
        return "none";
      return standingOf(answer, { pins, about, now: thisMoment(now) });
    },
  };
}

type Told = { ref: string; proof?: Proof; clear: boolean; at: number };

/** Whether this clear answer was written less than REWRITE_MS ago. */
function writtenNow(
  known: Stored,
  { ref, proof, now }: Pick<Told, "ref" | "proof"> & { now: number },
) {
  const was = proof
    ? known.signed[sessionRefOf(ref, proof.session)]?.at
    : known.clear[ref];
  return was !== undefined && was <= now && now - was < REWRITE_MS;
}

/** What is kept once the control plane has said `clear`, or not, of `ref`. */
function toldAt(known: Stored, { ref, clear, proof, at }: Told): Stored {
  if (!clear) {
    delete known.clear[ref];
    for (const session of Object.keys(known.signed))
      if (session.startsWith(`${ref}:`)) delete known.signed[session];
    known.stopped[ref] = at;
  } else if (proof) {
    const answer: KeptAnswer = { token: proof.token, ...proof.asked };
    known.signed[sessionRefOf(ref, proof.session)] = answer;
  } else known.clear[ref] = at;
  return known;
}

/** Why a request got no answer, or null when it failed some other way. */
export function unansweredBy(error: unknown): "connection" | "timeout" | null {
  if (!(error instanceof Error)) return null;
  if (error.name === "TimeoutError") return "timeout";
  const causes = [error, (error as { cause?: unknown }).cause];
  const cause = causes[1] as { errors?: unknown[] } | undefined;
  if (Array.isArray(cause?.errors)) causes.push(...cause.errors);
  return causes.some((each) =>
    CONNECTION_CODES.has(String((each as { code?: unknown })?.code)),
  )
    ? "connection"
    : null;
}

/** A request that couldn't reach the control plane at all. */
const CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * Sends a request with `timeoutMs`, or OPEN_TIMEOUT_MS while the breaker
 * holds. Unanswered is thrown when it couldn't connect, ran out of time or
 * got a 5xx: the call goes ahead only past entries marked `allow`. Only a
 * failure to connect, or a time-out where `timeoutOpens`, opens the
 * breaker. Anything else, a redirect too, is an answer the caller blocks
 * on. Without a reach (nothing marked `allow`) it only says which failures
 * were unanswered.
 */
export async function ask(
  reach: Reach | null,
  send: (signal: AbortSignal) => Promise<Response>,
  {
    timeoutMs,
    timeoutOpens = false,
  }: { timeoutMs: number; timeoutOpens?: boolean },
): Promise<Response> {
  const limit = reach?.open()
    ? Math.min(timeoutMs, OPEN_TIMEOUT_MS)
    : timeoutMs;
  let response: Response;
  try {
    response = await send(AbortSignal.timeout(limit));
  } catch (error) {
    const why = unansweredBy(error);
    if (!why) throw error;
    if (why === "connection" || timeoutOpens) reach?.unanswered();
    throw why === "timeout"
      ? new Unanswered("it timed out", why)
      : new Unanswered("no connection");
  }
  if (response.status >= 500)
    throw new Unanswered(
      `HTTP ${response.status}`,
      (await saysBusy(response)) ? "busy" : undefined,
    );
  reach?.answered();
  return response;
}

/** Why a connected call is blocked when the control plane can't answer. */
export const unansweredReasons = {
  /** Its run's stop and pause can't be confirmed recently enough. */
  unconfirmed:
    "Nodrail: the control plane can't be reached, and whether this run is stopped or its agent paused wasn't confirmed in the last 30 seconds, so this connected call is blocked. Restore connectivity to the control plane.",
  /** Its last word can't be dated here: the clocks disagree. */
  clocksApart:
    "Nodrail: the control plane can't be reached, and this machine's clock is more than 5 seconds from the control plane's, so how old its last answer is can't be told and this connected call is blocked. Set the clock and restore connectivity to the control plane.",
  /** A run limit that doesn't go ahead without the control plane. */
  runLimit: (id: string) =>
    `Nodrail: the control plane can't be reached, and run limit ${id} can't be counted without it (it doesn't say unreachable: allow), so this connected call is blocked. Restore connectivity to the control plane.`,
};
