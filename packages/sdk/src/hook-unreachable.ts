// What the hook does when the control plane can't answer, for a policy
// with an entry marked `unreachable: allow` (unreachable-entries.ts). A
// policy without one blocks every connected call it can't get answered, as
// it always has, and none of this is read or written.
//
// Facts are kept in one small file under ~/.nodrail/reach, per control
// plane, which the setup guard keeps agents' commands from writing. Every
// change is made under a lock, so hooks running side by side lose none.
// - the breaker: "unanswered until T", T at most BREAKER_MS ahead. Set by a
//   request that couldn't connect, or an access check that had its full
//   time. While it holds, requests are still sent, with a shorter time
//   limit: a control plane that answers always says whether a run is
//   stopped. One cut off by that shorter limit says nothing of the control
//   plane, which may only be slow, so it doesn't open the breaker again, and
//   a call it has to count is never cut short.
// - when the control plane last said a run and its agent were neither
//   stopped nor paused, and when it last said they were. Stops and pauses
//   can't be marked `allow`: without an answer, a call goes ahead only
//   within STOP_GRACE_MS of a "neither" answer, and only when no stop or
//   pause was said since, so a stop or pause given while the network is
//   cut holds every call once the grace is over. The answer counts from
//   when its request was sent: a stop said meanwhile is later than it. A
//   stored time ahead of now, or older than the grace, says nothing.
// - a marker for each stop or pause it said (stop-markers.ts), so one is
//   never lost when this file can't be changed.
// These are local files: code the agent runs, outside the hook's sight, can
// rewrite them during an outage. A project that pins its workspace's keys
// takes only the control plane's signed "neither" (signed-reach.ts), so a
// forged time says nothing there (docs/security-model.md).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { withProcessLock } from "./local-lock.ts";
import type { PolicyDocument } from "./policies.ts";
import { identity, readIfThere, retryWhileOpen } from "./replace-file.ts";
import { readRegular } from "./regular-file.ts";
import { STOP_GRACE_MS, type AnswerAbout } from "./signed-answer.ts";
import { keptAnswer, standingOf, thisMoment } from "./signed-reach.ts";
import { canMark, lastMark, mark, tidy } from "./stop-markers.ts";
import { usesUnreachable } from "./unreachable-entries.ts";

/** How long a run's last "neither stopped nor paused" answer stands in for one. */
export { STOP_GRACE_MS };

/** How long one request that couldn't connect keeps the breaker open. */
export const BREAKER_MS = 10_000;
/** The time limit of each request while the breaker is open. */
export const OPEN_TIMEOUT_MS = 300;
/** How long a change to the file waits for another hook's. */
const LOCK_WAIT_MS = 1_000;
/** How long a look at the file outside its lock waits for a program that has it open. */
const LOOK_MS = 100;
/**
 * How far apart two hooks' clocks may be. On Windows each process keeps its
 * own, some ms apart, so an answer another hook just kept can have a time
 * slightly ahead: a change keeps it. And a clear answer counts past a stop
 * only when its request was sent this much after.
 */
const SKEW_MS = 1_000;
/** A clear answer this recent isn't written again: one write per second at most. */
const REWRITE_MS = 1_000;

/**
 * A request the control plane didn't answer: it was unreachable or failed.
 * `busy` is an answer: it is up, and nothing goes ahead past it.
 */
export class Unanswered extends Error {
  /** It ran out of time, or the server was busy with another change. */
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
   * they don't. `sent` is when its request was sent, which a clear answer
   * counts from. False when that couldn't be kept: a clear answer then isn't
   * there, and a stop has removed the file, so nothing is clear for any run
   * (nor when that fails too, see `standing`). Where keys are pinned, a
   * clear answer is kept only with its `proof`.
   */
  told(ref: string, clear: boolean, sent?: number, proof?: Proof): boolean;
  /**
   * A clear answer says `ref` goes ahead only if its request was sent after
   * this: when the control plane last said it was stopped or paused, plus
   * what two hooks' clocks may be apart. Undefined when it never did, as far
   * as is kept; Infinity when that can't be read.
   */
  stoppedAt(ref: string): number | undefined;
  /**
   * Whether it said `ref` goes ahead within the grace, and no stop since:
   * `clear`, `none`, or `apart` when the clocks differ too much to tell.
   * With pinned keys, only a signed answer about exactly `about` says so.
   * Never where a stop's marker couldn't be written, as one may be missing.
   */
  standing(ref: string, about?: AnswerAbout): "clear" | "apart" | "none";
  /** The keys the project pins; null for one that pins none. */
  pins: readonly string[] | null;
};

/** The signed answer that says a run and agent go ahead, in one session. */
export type Proof = {
  token: string;
  session: string;
  /** The machine's uptime when its request was sent. */
  up: number;
};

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

/** When the requests of the clear answers kept were sent, by whom they are about. */
const clearedAt = ({ clear, signed }: Stored): [string, number][] => [
  ...Object.entries(clear),
  ...Object.entries(signed).map(([ref, { at }]): [string, number] => [ref, at]),
];

/**
 * What the file holds. Throws when it is there and can't be read: that isn't
 * empty. One that isn't what a hook writes is: hooks write it whole, so
 * something else changed it, and nothing would mend it if it were kept.
 * Taking it as empty fails closed, as no run is clear in an empty file.
 */
function read(file: string, most?: number): Stored {
  const text = readIfThere(file, most, readRegular);
  if (text === null) return EMPTY;
  try {
    return stored.parse(JSON.parse(text));
  } catch {
    return EMPTY;
  }
}

/**
 * What the file says to a hook that changes nothing: unreadable, nothing. A
 * clear answer stamped too far ahead is dropped from it for good, or it would
 * count once the clock gets there.
 */
function look(file: string, now: () => number): Stored {
  let known: Stored;
  try {
    known = read(file, LOOK_MS);
  } catch {
    return EMPTY;
  }
  const ahead = now() + SKEW_MS;
  const dropped =
    clearedAt(known).some(([, at]) => at > ahead) &&
    change(file, (found) => kept(found, now(), found.until));
  return dropped ? kept(known, now(), known.until) : known;
}

/**
 * Written whole, or not at all: a reader never sees half a file. `readAt` is
 * the file `value` was made from: one removed since, for a stop that couldn't
 * be kept, isn't put back.
 */
function write(file: string, value: Stored, readAt: string) {
  const temporary = `${file}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  try {
    retryWhileOpen(() => {
      if (identity(file) !== readAt) throw new Error(`${file} changed`);
      renameSync(temporary, file);
    });
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Changes the file under its lock, so a change another hook makes at the
 * same time is never overwritten. False when it couldn't be made, and nothing
 * was written: the lock stayed busy past its wait, or the file can't be read
 * or replaced. A change dropped that way only ever fails closed (an answer
 * not kept is a call blocked in an outage).
 */
function change(file: string, edit: (known: Stored) => Stored | null) {
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    withProcessLock(
      `${file}.lock`,
      () => {
        const readAt = retryWhileOpen(() => identity(file));
        const next = edit(read(file));
        if (next) write(file, next, readAt);
      },
      undefined,
      { wait: LOCK_WAIT_MS },
    );
    return true;
  } catch {
    return false;
  }
}

/** Only what can still say something: answers within the grace, by any hook's clock. */
function current<T>(
  answers: Record<string, T>,
  now: number,
  timeOf: (answer: T) => number,
) {
  return Object.fromEntries(
    Object.entries(answers).filter(([, answer]) => {
      const at = timeOf(answer);
      return at <= now + SKEW_MS && now - at <= STOP_GRACE_MS;
    }),
  );
}

/** What is kept at `now`: the breaker as given, and answers within the grace. */
const kept = (known: Stored, now: number, until?: number): Stored => ({
  ...(until === undefined ? {} : { until }),
  clear: current(known.clear, now, (at) => at),
  stopped: current(known.stopped, now, (at) => at),
  signed: current(known.signed, now, ({ at }) => at),
});

/** Whether the breaker in `file` holds at `at`: never past BREAKER_MS ahead. */
function holds(file: string, at: number) {
  const { until } = look(file, () => at);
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
      if (look(file, now).until === undefined) return;
      change(file, (known) => kept(known, now()));
    },
    told(ref, clear, sent = now(), proof) {
      if (!clear) return stop(file, ref, now);
      // Unsigned, it says nothing for later where keys are pinned.
      if (pins && !proof) return true;
      const was = saidAt(look(file, now), ref, proof?.session);
      if (was !== undefined && was <= sent && sent - was < REWRITE_MS)
        return true;
      const saved = change(file, (known) => {
        const next = kept(known, now(), known.until);
        // Never one older than another hook kept meanwhile.
        if (sent < (saidAt(next, ref, proof?.session) ?? sent)) return next;
        if (proof) {
          const { token, session, up } = proof;
          next.signed[sessionRefOf(ref, session)] = { token, at: sent, up };
        } else next.clear[ref] = sent;
        return next;
      });
      // So a resumed run whose stop was stamped ahead goes ahead again.
      if (saved) tidy(file, now(), { skew: SKEW_MS, restamp: true });
      return saved;
    },
    stoppedAt: (ref) => stoppedAt(file, ref),
    standing(ref, about) {
      const known = look(file, now);
      const at = saidAt(known, ref, pins ? about?.session : undefined);
      const time = now();
      if (at === undefined || at > time || time - at > STOP_GRACE_MS)
        return "none";
      if (pins) {
        if (!about) return "none";
        const answer = known.signed[sessionRefOf(ref, about.session)];
        const said = standingOf(answer, { pins, about, now: thisMoment(now) });
        if (said !== "clear") return said;
      }
      // Asked last: a marker written since the file was read counts.
      return canMark(file, time) && at > (stoppedAt(file, ref) ?? -Infinity)
        ? "clear"
        : "none";
    },
  };
}

/** When the clear answer kept for `ref`, or for its `session` if signed, was asked for. */
const saidAt = ({ clear, signed }: Stored, ref: string, session?: string) =>
  session === undefined ? clear[ref] : signed[sessionRefOf(ref, session)]?.at;

/** Whether `key` names `ref`, or a session of it. */
const isOf = (ref: string, key: string) =>
  key === ref || key.startsWith(sessionRefOf(ref, ""));

/**
 * Keeps a stop or pause: its marker first, which waits for no lock, then in
 * the file. It ends every clear answer kept for `ref`, whatever the session,
 * and is never older than one, even after the clock was put back. Where
 * neither could be kept the file goes.
 */
function stop(file: string, ref: string, now: () => number) {
  const ended = clearedAt(look(file, now)).filter(([key]) => isOf(ref, key));
  const was = Math.max(0, ...ended.map(([, at]) => at));
  const marked = () => mark(file, ref, Math.max(now(), was));
  const first = marked();
  const saved = change(file, (known) => {
    const at = now();
    const next = kept(known, at, known.until);
    delete next.clear[ref];
    for (const key of Object.keys(next.signed))
      if (isOf(ref, key)) delete next.signed[key];
    next.stopped[ref] = at;
    return next;
  });
  // A change that was made left no clear answer far ahead in the file.
  tidy(file, now(), { skew: SKEW_MS, restamp: saved });
  // The change waited for the lock or the file: what was in the marker's way
  // may be gone.
  if (first || saved || marked()) return true;
  try {
    retryWhileOpen(() => rmSync(file, { force: true }));
  } catch {
    // Nothing can be kept or removed here: `standing` finds the folder
    // takes no marker, and says no.
  }
  return false;
}

function stoppedAt(file: string, ref: string) {
  try {
    const said = [read(file, LOOK_MS).stopped[ref], lastMark(file, ref)];
    const times = said.filter((at) => at !== undefined);
    return times.length ? Math.max(...times) + SKEW_MS : undefined;
  } catch {
    return Infinity;
  }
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

type Asking = {
  timeoutMs: number;
  timeoutOpens?: boolean;
  /** The control plane counts the call: cut short, it would go uncounted. */
  counts?: boolean;
};

/** The request's time limit: a shorter one while the breaker holds. */
const limitOf = (reach: Reach | null, { timeoutMs, counts }: Asking) =>
  !counts && reach?.open() ? Math.min(timeoutMs, OPEN_TIMEOUT_MS) : timeoutMs;

/**
 * Sends a request with `timeoutMs`, or OPEN_TIMEOUT_MS while the breaker
 * holds. Unanswered is thrown when it couldn't connect, ran out of time or
 * got a 5xx: the call goes ahead only past entries marked `allow`. Only a
 * failure to connect, or a time-out where `timeoutOpens` and the request
 * had all of `timeoutMs`, opens the breaker. A request with `counts` always
 * has all of it. Anything else, a redirect too, is an answer the caller blocks
 * on. Without a reach (nothing marked `allow`) it only says which failures
 * were unanswered.
 */
export async function ask(
  reach: Reach | null,
  send: (signal: AbortSignal) => Promise<Response>,
  asking: Asking,
): Promise<Response> {
  const limit = limitOf(reach, asking);
  let response: Response;
  try {
    response = await send(AbortSignal.timeout(limit));
  } catch (error) {
    const why = unansweredBy(error);
    if (!why) throw error;
    const full = asking.timeoutOpens && limit === asking.timeoutMs;
    if (why === "connection" || full) reach?.unanswered();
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
  /** It is up, and another change was in this call's way. */
  busy: "Nodrail: the control plane is busy with other calls, so this connected call wasn't decided and is blocked. Retry it.",
  /** A run limit that doesn't go ahead without the control plane. */
  runLimit: (id: string) =>
    `Nodrail: the control plane can't be reached, and run limit ${id} can't be counted without it (it doesn't say unreachable: allow), so this connected call is blocked. Restore connectivity to the control plane.`,
};
