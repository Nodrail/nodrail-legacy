import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { fingerprint } from "@nodrail/sdk/protocol";
import {
  evidenceSubmitInput,
  type EvidenceStoredDto,
  type EvidenceSubmitInput,
} from "@/contracts/v1/evidence";
import { resolvedShape } from "@/contracts/v1/resolved-shape";
import { validateValue } from "@/contracts/v1/shapes-engine";
import { asSystem, parseRows } from "@/server/db/context";
import {
  keptFrom,
  pinnedProjection,
} from "@/server/modules/contracts/authoritative";
import { unclassified } from "@/server/modules/contracts/runtime-receipts";
import { EvidenceError } from "./errors";
import {
  githubActionsKeys,
  verifyActionsToken,
  type ActionsClaims,
  type KeySource,
} from "./oidc";
import { resolveVerifier, type AboutKey, type Scope } from "./token-verifiers";
import { evidenceAudience } from "./verifiers";

export { isJobWorkflow, trustedVerifiers, type Scope } from "./token-verifiers";

/**
 * `POST /api/v1/evidence`: a CI job's evidence, authenticated by
 * its GitHub Actions OIDC token and bound to the exact commit it ran on.
 *
 * - The workspace comes from the token's audience; the verifier from the
 *   token's repository and exact workflow, looked up in that workspace only.
 * - The subject is computed here, `cleanRevision(claims.sha)`, or for
 *   evidence declared about a key, the value the body names, checked against
 *   the published declaration and the token's `ref`.
 * - The value is validated by the server against the contract the intended
 *   revision published; the event keeps its projection, and for the gate
 *   evaluator only, the valid value without classified paths.
 * - One event per (verifier, run, attempt, evidence, key) and one use per
 *   token, both bound to the body: the same body again answers the stored
 *   event, another body is refused. A replay never adds a row, so it can't
 *   make evidence look fresher.
 */

/**
 * The revision of a clean checkout at `commit`, as the engine's
 * `workRevision` reads it: HEAD, an empty diff and no untracked files, each
 * part length-prefixed. Equal to `workRevision` only on a clean tree at
 * exactly that commit. Kept here until the engine exports `cleanRevision`.
 */
export function cleanRevision(commit: string) {
  const hash = createHash("sha256");
  for (const part of [`${commit}\n`, "", ""])
    hash.update(`${Buffer.byteLength(part)}\n`).update(part);
  return `sha256:${hash.digest("hex")}`;
}

/** A merge commit isn't the head anyone works on. */
export const UNSUPPORTED_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
]);

const storedRow = z.object({
  id: z.string(),
  body_digest: z.string(),
  subject: z.string(),
  contract_digest: z.string(),
  validation: z.enum(["valid", "invalid"]),
  issues: z.array(z.object({ path: z.string().nullable(), code: z.string() })),
  issue_count: z.number(),
  received_at: z.date(),
});
type Stored = z.infer<typeof storedRow>;

const toDto = (
  row: Stored,
  evidence: string,
  replayed: boolean,
): EvidenceStoredDto => ({
  id: row.id,
  evidence,
  subject: row.subject,
  contract: row.contract_digest,
  validation: row.validation,
  issues: row.issues,
  issue_count: row.issue_count,
  received_at: row.received_at.toISOString(),
  replayed,
});

const STORED_COLUMNS = `id, body_digest, contract_digest, validation, issues,
  issue_count, received_at,
  COALESCE(subject_revision, 'key.' || subject_key) AS subject`;

const STORED = `SELECT ${STORED_COLUMNS}
  FROM nodrail.contract_events`;

/** The token's single audience, which must name the body's workspace. */
export function checkAudience(claims: ActionsClaims, workspaceId: string) {
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (audiences.length !== 1 || audiences[0] !== evidenceAudience(workspaceId))
    throw new EvidenceError("audience-mismatch");
}

/**
 * The one event a submission can store: this run and attempt, the evidence
 * and its event key, and for evidence about a key, that project's value, so
 * one run may speak for several values but for each only once.
 */
const eventKey = (
  claims: ActionsClaims,
  body: EvidenceSubmitInput,
  about: AboutKey,
) =>
  `gh:${createHash("sha256")
    .update(
      JSON.stringify([
        claims.run_id,
        claims.run_attempt,
        body.evidence,
        body.event_key,
        ...(about ? [about.digest] : []),
      ]),
    )
    .digest("hex")}`;

/** The event a key already holds, if any. */
async function storedEvent(
  scope: Scope,
  where: { verifierId: string; key?: string; id?: string },
) {
  const [row] = parseRows(
    storedRow,
    await scope.manager.query(
      `${STORED}
       WHERE workspace_id = $1 AND verifier_id = $2
         AND ($3::text IS NULL OR idempotency_key = $3)
         AND ($4::uuid IS NULL OR id = $4)`,
      [
        scope.workspaceId,
        where.verifierId,
        where.key ?? null,
        where.id ?? null,
      ],
    ),
  );
  return row;
}

/**
 * Records the token's one use; a different body under it is a replay.
 * `eventId` is what the use stored: an evidence event, or an outcome
 * submission.
 */
export async function useToken(
  scope: Scope,
  use: {
    verifierId: string;
    jti: string;
    bodyDigest: string;
    eventId: string;
    expiresAt: number;
  },
) {
  const inserted: unknown[] = await scope.manager.query(
    `INSERT INTO nodrail.evidence_token_uses
       (workspace_id, verifier_id, jti, body_digest, event_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, to_timestamp($6))
     ON CONFLICT ON CONSTRAINT evidence_token_uses_once DO NOTHING
     RETURNING id`,
    [
      scope.workspaceId,
      use.verifierId,
      use.jti,
      use.bodyDigest,
      use.eventId,
      use.expiresAt,
    ],
  );
  if (inserted.length) return;
  const [earlier]: { body_digest: string }[] = await scope.manager.query(
    `SELECT body_digest FROM nodrail.evidence_token_uses
     WHERE workspace_id = $1 AND verifier_id = $2 AND jti = $3`,
    [scope.workspaceId, use.verifierId, use.jti],
  );
  if (earlier?.body_digest !== use.bodyDigest)
    throw new EvidenceError("token-replayed");
}

const revisionRow = z.object({ name: z.string(), schema: resolvedShape });

/** The token's non-secret claims, from which views build the run link. */
const provenanceOf = (claims: ActionsClaims, body: EvidenceSubmitInput) => ({
  repository: claims.repository,
  run_id: claims.run_id,
  run_attempt: claims.run_attempt,
  workflow_ref: claims.job_workflow_ref,
  ref: claims.ref,
  sha: claims.sha,
  event_name: claims.event_name,
  actor_id: claims.actor_id ?? null,
  event_key: body.event_key,
});

/** The value read by the server against the published contract. */
async function readValue(scope: Scope, body: EvidenceSubmitInput) {
  const [revision] = parseRows(
    revisionRow,
    await scope.manager.query(
      `SELECT name, schema FROM nodrail.contract_revisions
       WHERE workspace_id = $1 AND surface = 'evidence' AND digest = $2`,
      [scope.workspaceId, body.contract],
    ),
  );
  if (!revision) throw new EvidenceError("contract-mismatch");
  const issues = validateValue(revision.schema, body.value);
  const valid = issues.length === 0;
  const projection = await pinnedProjection(
    scope,
    "evidence",
    body.contract,
    revision.schema,
  );
  const kept = keptFrom(
    valid
      ? { state: "valid", value: body.value, findings: null }
      : { state: "invalid", issues },
    projection,
  );
  const authorized = valid
    ? unclassified(revision.schema.properties, body.value)
    : null;
  return { name: revision.name, kept, authorized };
}

/** Validates and keeps a new event; null when a concurrent one took the key. */
async function keepEvent(
  scope: Scope,
  input: {
    body: EvidenceSubmitInput;
    claims: ActionsClaims;
    verifierId: string;
    environmentId: string;
    about: AboutKey;
    key: string;
    bodyDigest: string;
  },
) {
  const { body, claims, about } = input;
  const { name, kept, authorized } = await readValue(scope, body);
  const [row] = parseRows(
    storedRow,
    await scope.manager.query(
      `INSERT INTO nodrail.contract_events
         (workspace_id, environment_id, authority, producer_class, surface,
          contract_name, contract_digest, projection_digest, verifier_id,
          evidence, idempotency_key, subject_revision, subject_key,
          subject_value_digest, subject_source,
          capture, validation, validated_by, projection_validation, payload,
          redacted, issues, issue_count, authorized_value, provenance,
          body_digest, occurred_at)
       VALUES ($1, $2, 'authoritative', 'externally-verified', 'evidence',
               $3, $4, $5, $6, $7, $8, $9, $10, $11, 'externally-verified',
               'captured', $12, 'server', $13, $14, $15, $16, $17, $18, $19,
               $20, clock_timestamp())
       ON CONFLICT ON CONSTRAINT contract_events_verified_once DO NOTHING
       RETURNING ${STORED_COLUMNS}`,
      [
        scope.workspaceId,
        input.environmentId,
        name,
        body.contract,
        kept.projectionDigest,
        input.verifierId,
        body.evidence,
        input.key,
        about ? null : cleanRevision(claims.sha),
        about?.key ?? null,
        about?.digest ?? null,
        kept.validation,
        kept.projectionValidation,
        JSON.stringify(kept.payload),
        JSON.stringify(kept.redacted),
        JSON.stringify(kept.issues),
        kept.issueCount,
        authorized && JSON.stringify(authorized),
        JSON.stringify(provenanceOf(claims, body)),
        input.bodyDigest,
      ],
    ),
  );
  return row;
}

/**
 * Checks the token and the body, then stores the event or answers the one
 * this exact submission already stored.
 */
export async function ingestEvidence(
  token: string,
  rawBody: unknown,
  keys: KeySource = githubActionsKeys,
): Promise<EvidenceStoredDto> {
  const claims = await verifyActionsToken(token, keys);
  const parsed = evidenceSubmitInput.safeParse(rawBody);
  if (!parsed.success) throw new EvidenceError("invalid-input");
  const body = parsed.data;
  checkAudience(claims, body.workspace);
  if (UNSUPPORTED_EVENTS.has(claims.event_name))
    throw new EvidenceError("event-unsupported");
  if (body.commit !== claims.sha) throw new EvidenceError("subject-mismatch");
  const bodyDigest = fingerprint(body);

  return asSystem(body.workspace, async (scope) => {
    const { verifier, environmentId, about } = await resolveVerifier(
      scope,
      claims,
      body,
    );
    const key = eventKey(claims, body, about);
    const use = {
      verifierId: verifier.id,
      jti: claims.jti,
      bodyDigest,
      expiresAt: claims.exp,
    };
    const answer = async (row: Stored, replayed: boolean) => {
      if (row.body_digest !== bodyDigest)
        throw new EvidenceError("event-conflict");
      await useToken(scope, { ...use, eventId: row.id });
      return toDto(row, body.evidence, replayed);
    };
    // A token already used answers by its body, before anything else.
    const [used]: { body_digest: string; event_id: string }[] =
      await scope.manager.query(
        `SELECT body_digest, event_id FROM nodrail.evidence_token_uses
         WHERE workspace_id = $1 AND verifier_id = $2 AND jti = $3`,
        [scope.workspaceId, verifier.id, claims.jti],
      );
    if (used && used.body_digest !== bodyDigest)
      throw new EvidenceError("token-replayed");
    const earlier = await storedEvent(scope, {
      verifierId: verifier.id,
      ...(used ? { id: used.event_id } : { key }),
    });
    if (earlier) return answer(earlier, true);
    const kept = await keepEvent(scope, {
      body,
      claims,
      verifierId: verifier.id,
      environmentId,
      about,
      key,
      bodyDigest,
    });
    if (kept) return answer(kept, false);
    // Another request stored this key between the read and the insert.
    const raced = await storedEvent(scope, { verifierId: verifier.id, key });
    if (!raced) throw new EvidenceError("event-conflict");
    return answer(raced, true);
  });
}
