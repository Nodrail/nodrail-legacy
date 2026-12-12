import "server-only";
import type { EntityManager } from "typeorm";
import type {
  EvidenceReason,
  EvidenceStatusDto,
} from "@/contracts/v1/evidence";
import {
  matchWhere,
  satisfiesAuthority,
  type CompiledCondition,
  type ProducerClass,
} from "@/contracts/v1/shapes-engine";

/** A gate requirement on evidence, as a published revision pinned it. */
export type EvidenceNeed = {
  evidence: string;
  authority: ProducerClass;
  where: CompiledCondition[];
  /** The binding's contract in that revision. */
  contractDigest: string;
  /** The verifiers that binding names. */
  verifiers: string[];
  /** Runtime reads are limited to verifiers in the project pin. */
  projectScoped?: boolean;
  /** Only results received this recently count. */
  maxAgeSeconds?: number | null;
  /** At least this many passing results in a row, the latest among them. */
  count?: number | null;
};

type Result = {
  id: string;
  producer_class: ProducerClass;
  contract_digest: string;
  validation: "valid" | "invalid" | null;
  authorized_value: Record<string, unknown> | null;
  received_at: Date;
  /** The branch or tag the job ran on, from its signed token. */
  ref: string | null;
  verifier: string;
  revoked_at: Date | null;
};

/**
 * What a requirement reads now: the revision, or a key's value digest, with
 * whether a job on a ref may speak for that value as the key is declared
 * now. It is asked again here, so a key declared more strictly since doesn't
 * leave what was said under the older declaration standing.
 */
export type EvidenceSubject =
  | { revision: string }
  | { key: string; digest: string; speaksFor: (ref: string | null) => boolean };

/**
 * The results about the subject that count, newest first: those received
 * inside `maxAgeSeconds` by this database's clock, which nothing a job or a
 * hook says can move, and no more than the `count` needs.
 */
function resultsAbout(
  scope: { manager: EntityManager; workspaceId: string },
  environmentIds: string[],
  need: EvidenceNeed,
  subject: EvidenceSubject,
): Promise<Result[]> {
  const about =
    "revision" in subject
      ? { where: "e.subject_revision = $8", values: [subject.revision] }
      : {
          where: "e.subject_key = $8 AND e.subject_value_digest = $9",
          values: [subject.key, subject.digest],
        };
  return scope.manager.query(
    `SELECT e.id, e.producer_class, e.contract_digest, e.validation,
            e.authorized_value, e.received_at, e.provenance->>'ref' AS ref,
            v.name AS verifier, v.revoked_at
     FROM nodrail.contract_events e
     JOIN nodrail.evidence_verifiers v
       ON v.workspace_id = e.workspace_id AND v.id = e.verifier_id
     WHERE e.workspace_id = $1 AND e.environment_id = ANY($2::uuid[])
       AND e.evidence = $3 AND ${about.where}
       AND e.authority = 'authoritative'
       AND ($4::text[] IS NULL OR (v.name = ANY($4) AND e.contract_digest = $5))
       AND ($6::int IS NULL
            OR e.received_at >= clock_timestamp() - make_interval(secs => $6))
     ORDER BY e.seq DESC
     LIMIT $7`,
    [
      scope.workspaceId,
      environmentIds,
      need.evidence,
      need.projectScoped ? need.verifiers : null,
      need.contractDigest,
      need.maxAgeSeconds ?? null,
      need.count ?? 1,
      ...about.values,
    ],
  );
}

/** What one result says of the requirement, first failure first. */
function judge(
  need: EvidenceNeed,
  subject: EvidenceSubject,
  row: Result,
): EvidenceReason {
  if (!satisfiesAuthority(row.producer_class, need.authority))
    return "authority";
  if (!need.verifiers.includes(row.verifier)) return "producer_not_allowed";
  if (row.revoked_at) return "verifier_revoked";
  if ("speaksFor" in subject && !subject.speaksFor(row.ref))
    return "key_mismatch";
  if (row.contract_digest !== need.contractDigest) return "contract_mismatch";
  if (row.validation !== "valid") return "invalid";
  if (!matchWhere(need.where, row.authorized_value ?? {})) return "where_unmet";
  return "met";
}

/**
 * Whether evidence meets a requirement for one subject, checked
 * in the design's order, first failure first: the subject is known; an
 * event exists for it, recent enough (the last received decides, by `seq`);
 * its producer class reaches the authority; the revision's binding names its
 * verifier; that verifier isn't revoked (retroactively); for a key, its job
 * may speak for the value as the key is declared now; it was validated
 * against the pinned contract; it is valid; `where` holds on its value; and
 * as many in a row as `count` asks pass the same way.
 *
 * Only verifier events are read: a reported row, or an installation's,
 * never satisfies a Cloud evaluation.
 */
export async function evidenceShortfall(
  scope: { manager: EntityManager; workspaceId: string },
  environmentIds: string[],
  need: EvidenceNeed,
  subject: EvidenceSubject | null,
): Promise<EvidenceStatusDto> {
  const status = (reason: EvidenceReason, row?: Result): EvidenceStatusDto => ({
    met: reason === "met",
    reason_code: reason,
    event_id: row?.id ?? null,
    verifier: row
      ? {
          name: row.verifier,
          revoked_at: row.revoked_at?.toISOString() ?? null,
        }
      : null,
    received_at: row?.received_at.toISOString() ?? null,
  });
  if (!subject) return status("subject_unknown");
  const results = await resultsAbout(scope, environmentIds, need, subject);
  const [latest] = results;
  if (!latest) return status("no_event");
  const reason = judge(need, subject, latest);
  if (reason !== "met") return status(reason, latest);
  const passing = results.filter(
    (row) => judge(need, subject, row) === "met",
  ).length;
  return status(passing >= (need.count ?? 1) ? "met" : "too_few", latest);
}
