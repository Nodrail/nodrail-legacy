import "server-only";
import { z } from "zod";
import type { EntityManager } from "typeorm";
import type { EvidenceSubmitInput } from "@/contracts/v1/evidence";
import { parseRows } from "@/server/db/context";
import { EvidenceError } from "./errors";
import { checkKeyValue, keyValueDigest } from "./key-subject";
import { refMatches, type ActionsClaims } from "./oidc";

// Who a CI token speaks for, and about what: the verifiers it may use, and
// for evidence the published binding that names one.

export type Scope = { manager: EntityManager; workspaceId: string };

const verifierRow = z.object({
  id: z.string(),
  name: z.string(),
  environment_ids: z.array(z.string()),
  allowed_refs: z.array(z.string()),
  accepts_outcomes: z.boolean(),
  accepts_runs: z.boolean(),
});
type VerifierRow = z.infer<typeof verifierRow>;

/** Whether the token is from a workflow `nodrail apply` writes for a job. */
export const isJobWorkflow = (
  claims: Pick<ActionsClaims, "job_workflow_ref">,
) => /\/\.github\/workflows\/nodrail-job-[^/@]*@/.test(claims.job_workflow_ref);

/**
 * The verifiers this token may speak for, in the environment named: active,
 * with its repository and exact workflow, `keep` (another use's own
 * condition, refused as `refusal`), a ref they allow, and that environment.
 * A verifier that accepts job runs speaks for them only (`keep.runs`): its
 * workflow runs an agent, which can ask GitHub for a token of its own, so
 * it never produces evidence or PR outcomes.
 */
export async function trustedVerifiers(
  scope: Scope,
  claims: ActionsClaims,
  environmentSlug: string,
  keep?: {
    test: (verifier: VerifierRow) => boolean;
    refusal: () => Error;
    runs?: true;
  },
) {
  const { manager, workspaceId } = scope;
  const found = parseRows(
    verifierRow,
    await manager.query(
      `SELECT v.id, v.name, v.environment_ids::text[] AS environment_ids,
              v.allowed_refs, v.accepts_outcomes, v.accepts_runs
       FROM nodrail.evidence_verifiers v
       JOIN nodrail.workspaces w ON w.id = v.workspace_id
       WHERE v.workspace_id = $1 AND v.repository_id = $2
         AND v.job_workflow_ref = $3 AND v.revoked_at IS NULL
         AND w.archived_at IS NULL
       ORDER BY v.name`,
      [workspaceId, claims.repository_id, claims.job_workflow_ref],
    ),
  );
  // A job workflow vouches only for its own job runs: by its path, which
  // holds without any switch, and by any verifier for it that sends them.
  if (
    !keep?.runs &&
    (isJobWorkflow(claims) || found.some((verifier) => verifier.accepts_runs))
  )
    throw new EvidenceError("job-workflow");
  if (!found.length) throw new EvidenceError("verifier-unknown");
  const kept = keep ? found.filter(keep.test) : found;
  if (!kept.length) throw keep!.refusal();
  const onRef = kept.filter(
    (v) =>
      !v.allowed_refs.length ||
      v.allowed_refs.some((glob) => refMatches(glob, claims.ref)),
  );
  if (!onRef.length) throw new EvidenceError("ref-not-allowed");
  const [environment]: { id: string }[] = await manager.query(
    `SELECT id FROM nodrail.environments WHERE workspace_id = $1 AND slug = $2`,
    [workspaceId, environmentSlug],
  );
  const here = onRef.filter(
    (v) => environment && v.environment_ids.includes(environment.id),
  );
  if (!environment || !here.length)
    throw new EvidenceError("environment-not-allowed");
  return { verifiers: here, environmentId: environment.id };
}

type PublishedBinding = {
  contract_digest: string;
  verifiers: string[];
  subject_key: string | null;
  project_id: string;
  workspace_revision: string;
};

/** What evidence about a key is kept under; null: the commit's revision. */
export type AboutKey = { key: string; digest: string } | null;

/**
 * The verifier this token speaks for: one it may speak for in the
 * environment, named by an evidence binding of the environment's intended
 * revision that is about what the body says. For a key, also whose it is and
 * the value's digest, once the value is one this token may speak for.
 */
export async function resolveVerifier(
  scope: Scope,
  claims: ActionsClaims,
  body: EvidenceSubmitInput,
) {
  const { verifiers: here, environmentId } = await trustedVerifiers(
    scope,
    claims,
    body.environment,
  );
  const { subject } = body;
  const published: PublishedBinding[] = await scope.manager.query(
    `SELECT b.contract_digest, b.verifiers, b.subject_key, b.project_id,
              b.workspace_revision
       FROM nodrail.evidence_bindings b
       JOIN nodrail.intended_revisions i
         ON i.workspace_id = b.workspace_id
        AND i.environment_id = b.environment_id
        AND i.project_id = b.project_id AND i.revision = b.workspace_revision
       WHERE b.workspace_id = $1 AND b.environment_id = $2 AND b.evidence = $3`,
    [scope.workspaceId, environmentId, body.evidence],
  );
  const bindings = published.filter(
    (b) =>
      b.subject_key === (subject?.key ?? null) &&
      (!subject?.project || b.project_id === subject.project),
  );
  const named = (among: PublishedBinding[]) =>
    here.find((v) => among.some((b) => b.verifiers.includes(v.name)));
  const verifier = named(bindings);
  if (!verifier)
    throw new EvidenceError(
      named(published) ? "subject-mismatch" : "producer-not-allowed",
    );
  const allowed = bindings.filter(
    (b) =>
      b.verifiers.includes(verifier.name) &&
      b.contract_digest === body.contract,
  );
  const [binding] = allowed;
  if (!binding) throw new EvidenceError("contract-mismatch");
  if (!subject) return { verifier, environmentId, about: null };
  // One intended revision per project: two bindings are two projects'.
  if (allowed.length > 1) throw new EvidenceError("project-required");
  const { project_id: projectId, workspace_revision: revision } = binding;
  await checkKeyValue(
    scope,
    { environmentId, projectId, revision },
    subject,
    claims,
  );
  const { key, value } = subject;
  return {
    verifier,
    environmentId,
    about: {
      key,
      digest: keyValueDigest({
        workspaceId: scope.workspaceId,
        projectId,
        key,
        value,
      }),
    },
  };
}
