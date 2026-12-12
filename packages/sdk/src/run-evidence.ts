// What evidence proves to a gate requirement (S05 on C01), and why it
// falls short, in a fixed order: the first failure is the explanation.
//   1. the current revision can't be read
//   2. no event for this revision
//   3. the producer class is below the authority asked, or the evidence is
//      pinned to one local producer (`sources`) and another recorded it
//   4. the verifier was revoked (Cloud answers this one)
//   5. validated against another revision of the contract
//   6. the value is invalid or missing
//   7. `where` fails (the declared condition only, never an observed value)
// Local runtime-observed events are read from the ledger; externally
// verified ones come from Cloud's answer for the published requirement,
// never from a condition this side sends.
import type { EvidenceContract } from "./accountable-document.ts";
import { CHECK_PRODUCER } from "./accountable-document.ts";
import type { EvidenceEvent } from "./evidence.ts";
import type { EvidenceNeed } from "./policies.ts";
import { unreadableRevision } from "./run-receipts.ts";
import { satisfiesAuthority } from "./shapes/authority.ts";
import { matchWhere } from "./shapes/validate.ts";
import { EVIDENCE_KEYED_FEATURE } from "./evidence-feature.ts";
import { sinceMs } from "./step-query.ts";

/**
 * Cloud's answer for one published requirement and subject: the
 * `GET /api/v1/evidence/status` body as Cloud sends it (`EvidenceStatusDto`).
 * `reason_code` is Cloud's (`met`, `no_event`, `verifier_revoked`…), or
 * one this side sets when there was no answer: `offline`, `unauthorized`,
 * `unpublished`, `unsupported` (it doesn't read evidence by key, age or
 * count) or `error`.
 */
export type RemoteStatus = {
  met: boolean;
  reason_code: string;
  /** The event that decided, if one did. */
  event_id: string | null;
  verifier: { name: string; revoked_at: string | null } | null;
  received_at: string | null;
};

/** Reads evidence for one decision; each source is read at most once. */
export type EvidenceReader = {
  /** Local events of one evidence, in the order recorded. */
  local(name: string): EvidenceEvent[];
  /**
   * Cloud's answer for a gate's requirement about `value`, this run's key
   * value when the requirement reads one, or null when not asked.
   */
  remote(gate: string, index: number, value?: string): RemoteStatus | null;
  /** Where a verifier sends evidence, for the command a deny names. */
  submitTo?: SubmitTo;
};

/**
 * The workspace's id and the environment, the control plane's address when it
 * isn't the one a job sends to by default, and the keys a branch gives.
 */
export type SubmitTo = {
  url?: string;
  workspaceId?: string;
  environment?: string;
  branchKeys?: ReadonlySet<string>;
};

const short = (digest: string) => digest.replace(/^sha256:/, "").slice(0, 12);

/** The words for a code Cloud gave (its `evidenceReasons`); never a value. */
const REASONS: Record<
  string,
  (need: EvidenceNeed, status: RemoteStatus, words: string) => string
> = {
  subject_unknown: () => "the current revision can't be read",
  no_event: (need, _status, words) =>
    `no ${need.evidence} ${words}${need.max_age ? ` newer than ${need.max_age}` : ""}`,
  authority: (need) => `${need.evidence} here is below ${need.authority}`,
  producer_not_allowed: (need, _status, words) =>
    `the latest ${need.evidence} ${words} comes from a verifier this requirement doesn't accept`,
  verifier_revoked: (_need, { verifier }) =>
    `the verifier${verifier ? ` ${verifier.name}` : ""} was revoked${verifier?.revoked_at ? ` on ${verifier.revoked_at.slice(0, 10)}` : ""}; its evidence no longer counts`,
  contract_mismatch: (need) =>
    `the latest ${need.evidence} was validated against another revision of its contract; run the producer again under the published contract`,
  invalid: (need, _status, words) =>
    `the latest ${need.evidence} ${words} is invalid`,
  where_unmet: (need, _status, words) =>
    `the latest ${need.evidence} ${words} doesn't meet the where conditions`,
  too_few: (need, _status, words) =>
    `fewer than ${need.count} passing ${need.evidence} in a row ${words}${need.max_age ? ` in the last ${need.max_age}` : ""}`,
  key_mismatch: (need, _status, words) =>
    `the latest ${need.evidence} ${words} is from a job that can't speak for it as the key is declared now`,
  unpublished: () => "the control plane can't read this requirement",
  unsupported: () =>
    `this control plane doesn't read evidence by key, age or count (it doesn't list ${EVIDENCE_KEYED_FEATURE})`,
  unauthorized: () => "the token can't read evidence (it needs the read scope)",
  offline: () => "Cloud couldn't be reached",
};

function remoteReason(
  need: EvidenceNeed,
  status: RemoteStatus | null,
  subject: Subject,
) {
  if (!status)
    return `${need.evidence} is ${need.authority}, which only Cloud can confirm, and this hook has no Cloud connection to ask`;
  const code = status.reason_code;
  const words = Object.hasOwn(REASONS, code) ? REASONS[code] : undefined;
  return (
    words?.(need, status, wordsFor(need, subject)) ??
    `Cloud couldn't confirm ${need.evidence}`
  );
}

/** Whether the event is about the subject the requirement reads now. */
const about = (event: EvidenceEvent, subject: Subject) =>
  subject.kind === "revision"
    ? event.subject?.kind === "revision" &&
      event.subject.digest === subject.digest
    : event.subject?.kind === "key" &&
      event.subject.key === subject.key &&
      event.subject.value === subject.value;

/** A clock this far ahead of ours is still read as now; further, never. */
const SKEW_MS = 5 * 60_000;

/**
 * The events about the subject that count now: finished no later than
 * now (give or take the skew), and inside `max_age` when it has one.
 */
function current(
  events: EvidenceEvent[],
  subject: Subject,
  need: EvidenceNeed,
  now: Date,
) {
  const newest = now.getTime() + SKEW_MS;
  const oldest = need.max_age
    ? now.getTime() - sinceMs(need.max_age)
    : -Infinity;
  return events.filter((event) => {
    if (!about(event, subject)) return false;
    const finished = Date.parse(event.observed.finished_at);
    if (!(finished <= newest)) return false;
    // A clock a little ahead is read as now: never younger than now.
    return Math.min(finished, now.getTime()) >= oldest;
  });
}

/** The subject a requirement reads: the revision, or this run's key value. */
export type Subject =
  | { kind: "revision"; digest: string }
  | { kind: "key"; key: string; value: string };

/** The one local producer whose events count for the evidence, or null for any. */
export function pinnedProducer(
  contract: Pick<EvidenceContract, "producers"> | undefined,
): string | null {
  const local = contract?.producers.find((p) => p.class === "runtime-observed");
  return local?.id ?? null;
}

/** Why the event's producer can't meet the requirement, or null when it can. */
function producerShortfall(
  need: EvidenceNeed,
  here: EvidenceEvent,
  pinned: string | null,
): string | null {
  if (!satisfiesAuthority(here.producer.class, need.authority))
    return `${need.evidence} here is ${here.producer.class}; this gate needs ${need.authority}`;
  if (pinned !== null && here.producer.id !== pinned)
    return `the latest ${need.evidence} for this revision was recorded by ${here.producer.id}; only ${pinned} records it`;
  return null;
}

/** Why the event can't meet the requirement, or null when it can. */
function eventShortfall(
  need: EvidenceNeed,
  here: EvidenceEvent,
  pinned: string | null,
): string | null {
  const producer = producerShortfall(need, here, pinned);
  if (producer) return producer;
  if (here.contract !== need.contract)
    return `the latest ${need.evidence} was validated against another revision of its contract; run the producer again under the published contract`;
  if (here.validation.state === "missing")
    return `the latest ${need.evidence} ${wordsFor(need)} has no result: its command wrote none`;
  if (here.validation.state === "invalid") {
    const issues = here.validation.issues.map((i) => `${i.path}: ${i.code}`);
    return `the latest ${need.evidence} ${wordsFor(need)} is invalid (${issues.join(", ") || "invalid"})`;
  }
  if (need.where.length && !matchWhere(need.where, here.value))
    return `the latest ${need.evidence} ${wordsFor(need)} doesn't meet the where conditions`;
  return null;
}

/** "for this revision", or "for issue ENG-1". */
const wordsFor = (need: EvidenceNeed, subject?: Subject) =>
  subject?.kind === "key"
    ? `for ${subject.key} ${subject.value}`
    : need.subject === "revision"
      ? "for this revision"
      : `for this run's ${need.subject.slice(4)}`;

/** Why nothing about the subject counts: none, or none recent enough. */
function noneShortfall(
  need: EvidenceNeed,
  events: EvidenceEvent[],
  at: { subject: Subject; clean: string | null },
) {
  const recent = need.max_age ? ` newer than ${need.max_age}` : "";
  const { subject } = at;
  if (subject.kind === "key")
    return `no ${need.evidence} ${wordsFor(need, subject)}${recent}`;
  const any = events
    .filter((event) => event.subject?.kind === "revision")
    .at(-1);
  const digest = any?.subject?.kind === "revision" ? any.subject.digest : null;
  if (digest && digest === subject.digest)
    return `no ${need.evidence} for this revision${recent}`;
  if (digest && at.clean && digest === at.clean)
    return `your tree has uncommitted or untracked changes; ${need.evidence} was recorded for the commit only`;
  return digest
    ? `no ${need.evidence} for this revision${recent} (the latest is for ${short(digest)}…; the work changed since)`
    : `no ${need.evidence} for this revision${recent}`;
}

function localShortfall(
  need: EvidenceNeed,
  events: EvidenceEvent[],
  at: {
    subject: Subject;
    clean: string | null;
    pinned: string | null;
    now: Date;
  },
): string | null {
  const counted = current(events, at.subject, need, at.now);
  const here = counted.at(-1);
  if (!here) return noneShortfall(need, events, at);
  // The latest decides: a later failure closes what an earlier pass opened.
  const latest = eventShortfall(need, here, at.pinned);
  if (latest) return latest;
  // `count` counts runs in a row: only the passes after the latest failure.
  const least = need.count ?? 1;
  let passed = 0;
  for (let i = counted.length - 1; i >= 0; i--) {
    if (eventShortfall(need, counted[i]!, at.pinned) !== null) break;
    passed++;
  }
  return passed >= least
    ? null
    : `${passed} passing ${need.evidence} in a row ${wordsFor(need, at.subject)}${need.max_age ? ` in the last ${need.max_age}` : ""}; this gate needs ${least}`;
}

/**
 * What produces the evidence, so an agent can fix a deny without guessing:
 * the check runner, `nodrail evidence run`, or CI with a verifier.
 */
export function evidenceRemedy(
  need: EvidenceNeed,
  contract: Pick<EvidenceContract, "producers"> | undefined,
): string {
  if (pinnedProducer(contract) === CHECK_PRODUCER)
    return `run check ${need.evidence}: call the MCP tool nodrail_run_check with name ${need.evidence} (a person enables it with nodrail mcp --allow-checks)`;
  return `run nodrail evidence run ${need.evidence} -- <its command>`;
}

/** The control plane said nothing about the evidence: sending it again can't help. */
const NO_ANSWER = new Set(["offline", "error", "unauthorized"]);

/**
 * Who sends evidence only a verifier may, and the command its job runs. A
 * job alone can run it, so a person starts the workflow; for a key read from
 * a branch, on that branch, the only one that may speak for the value.
 */
function submitRemedy(need: EvidenceNeed, subject: Subject, to: SubmitTo) {
  const { url, workspaceId, environment, branchKeys } = to;
  const about = subject.kind === "key" ? ` --for ${subject.value}` : "";
  const on =
    subject.kind !== "key"
      ? "on this commit"
      : `${branchKeys?.has(subject.key) ? "on the branch of" : "for"} ${subject.key} ${subject.value}`;
  const find = [
    ...(workspaceId ? [] : ["nodrail whoami --json says the workspace's id"]),
    ...(environment
      ? []
      : ["the environment is the one the policy is published to"]),
  ].join("; ");
  return `a person starts the verifier's workflow ${on}, which runs: nodrail evidence submit ${need.evidence}${about} --result <file> --workspace ${workspaceId ?? "<id>"} -e ${environment ?? "<environment>"}${url ? ` --url ${url}` : ""}${find ? ` (${find})` : ""}`;
}

/** What to do about an externally-verified requirement, by Cloud's answer. */
function verifiedRemedy(
  need: EvidenceNeed,
  subject: Subject,
  reason: string | undefined,
  to: SubmitTo,
) {
  if (reason === "unpublished") return "a person publishes it: nodrail apply";
  if (reason === "unsupported")
    return "a person upgrades the control plane, then runs nodrail apply";
  if (reason === undefined || NO_ANSWER.has(reason))
    return "a person checks the connection: nodrail status";
  return submitRemedy(need, subject, to);
}

/** Read by key, age or count, not as the latest about this revision. */
export const byHistory = (need: EvidenceNeed) =>
  need.subject !== "revision" ||
  need.count !== undefined ||
  need.max_age !== undefined;

/**
 * Read by key, age or count from what this machine records: only its own
 * events can say. An externally-verified one is the control plane's.
 */
export const localOnly = (need: EvidenceNeed) =>
  byHistory(need) && need.authority !== "externally-verified";

/** The subject this requirement reads now, or why it can't be read. */
function subjectOf(
  need: EvidenceNeed,
  reading: {
    subject: string | null;
    keys?: Record<string, string>;
    problem?: string | null;
  },
): Subject | string {
  if (need.subject === "revision")
    return reading.subject
      ? { kind: "revision", digest: reading.subject }
      : unreadableRevision(reading.problem);
  const key = need.subject.slice("key.".length);
  const value = reading.keys?.[key];
  return value
    ? { kind: "key", key, value }
    : `this run has no ${key}, so ${need.evidence} can't be read for one`;
}

/**
 * Why an evidence requirement is unmet, or null when it is met. `subject`
 * is the current revision, read only for a requirement about it; `keys`
 * the run's pinned key values; `clean` the revision of a clean checkout of
 * HEAD, which tells an uncommitted change from a new commit. A local
 * reason ends with what produces the evidence.
 */
export function evidenceShortfall(
  need: EvidenceNeed,
  where: { gate: string; index: number },
  reading: {
    subject: string | null;
    keys?: Record<string, string>;
    now?: Date;
    clean?: string | null;
    evidence: EvidenceReader | null;
    /** The evidence's contract: a `sources` pin on it narrows who counts. */
    contract?: Pick<EvidenceContract, "producers">;
    /** Why the subject is unknown, with what to do. */
    problem?: string | null;
  },
): string | null {
  const { evidence } = reading;
  const subject = subjectOf(need, reading);
  if (typeof subject === "string") return subject;
  if (!evidence) return `${need.evidence} can't be read here`;
  const ask = () =>
    evidence.remote(
      where.gate,
      where.index,
      subject.kind === "key" ? subject.value : undefined,
    );
  if (need.authority === "externally-verified")
    return verifiedShortfall(need, subject, ask(), evidence.submitTo ?? {});
  // A runtime-observed (or weaker) requirement can be met on this machine.
  const local = localShortfall(need, evidence.local(need.evidence), {
    subject,
    clean: reading.clean ?? null,
    pinned: pinnedProducer(reading.contract),
    now: reading.now ?? new Date(),
  });
  if (local === null || (!localOnly(need) && ask()?.met)) return null;
  return `${local}; ${evidenceRemedy(need, reading.contract)}`;
}

/** Why Cloud's answer, the only one that can, doesn't meet it. */
function verifiedShortfall(
  need: EvidenceNeed,
  subject: Subject,
  status: RemoteStatus | null,
  to: SubmitTo,
) {
  return status?.met
    ? null
    : `${remoteReason(need, status, subject)}; ${verifiedRemedy(need, subject, status?.reason_code, to)}`;
}

/** The requirement in words: only declared values. */
export function describeEvidence(need: EvidenceNeed) {
  const about =
    need.subject === "revision"
      ? "on the current revision"
      : `about this run's ${need.subject.slice("key.".length)}`;
  const age = need.max_age ? `, newer than ${need.max_age}` : "";
  const times = need.count && need.count > 1 ? `, ${need.count} times` : "";
  return `${need.evidence} (${need.authority}) ${about}${age}${times}${need.where.length ? " meeting its where conditions" : ""}`;
}
