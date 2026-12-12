// Evidence about a key, with an age and a count, held and judged here: a CI
// job says which value its evidence is about, and a gate on another machine
// opens only for that value. Who may say so is the verifier the workspace
// trusts; a key read from a branch must be the one the job's own token
// names; an age is this server's clock; the same receipt counts once; and
// another project's or workspace's evidence never answers.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { EVIDENCE_KEYED_FEATURE } from "@nodrail/sdk/protocol";
import { compilePolicies, evidencePins } from "@nodrail/sdk/yaml";
import type { ProjectApply } from "@/contracts/v1/project-apply";
import { AppError, withRuntime, withWorkspace } from "@/server/db/context";
import { EvidenceError } from "@/server/modules/evidence/errors";
import { ingestEvidence } from "@/server/modules/evidence/ingest";
import { keyValueDigest } from "@/server/modules/evidence/key-subject";
import {
  evidenceStatus,
  runtimeEvidenceStatus,
} from "@/server/modules/evidence/status";
import {
  createVerifier,
  revokeVerifier,
} from "@/server/modules/evidence/verifiers";
import { applyProject } from "@/server/modules/policies/project-apply";
import { previewPolicyFile } from "@/server/modules/policies/rule-files";
import {
  admin,
  createWorkspace,
  useDatabase,
  type TestWorkspace,
} from "./world";
import {
  actionsClaims,
  forger,
  jwt,
  now,
  REPOSITORY_ID,
  useIssuer,
  WORKFLOW,
} from "./oidc-issuer";

useDatabase();
const issuer = useIssuer();

const DEV = "development";
const EMPTY_TREE = `sha256:${"f".repeat(64)}`;

/** A gate on `approval`, read as `requirement` says; `keys` as declared. */
const policy = ({
  from = '["branch:([A-Z][A-Z0-9]+-\\\\d+)"]',
  pattern = "",
  subject = "key.issue",
  history = "",
} = {}) => `- required_engine_version: 13
- contracts:
    keys:
      issue: { from: ${from}, share: cloud${pattern ? `, pattern: "${pattern}"` : ""} }
    shapes:
      approval: { properties: { status: { values: [approved, refused], report: true } } }
    evidence:
      approval:
        shape: approval
        subject: ${subject}
        producers: [{ class: externally-verified, verifier: ci }]
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Approved
  id: approved
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: externally-verified
      subject: ${subject}
      where: { status: approved }
${history}  otherwise: deny
`;

type Connected = {
  w: TestWorkspace;
  input: ProjectApply;
  credential: string;
  contract: string;
  verifier: string;
  project: string;
};

async function verifierFor(w: TestWorkspace, over: object = {}) {
  const { id } = await withWorkspace(w.owner, w.id, (context) =>
    createVerifier(context, {
      name: "ci",
      repository_id: REPOSITORY_ID,
      repository: "acme/ci",
      job_workflow_ref: WORKFLOW,
      allowed_refs: ["refs/heads/**"],
      environments: [DEV],
      ...over,
    }),
  );
  return id;
}

/** What `nodrail apply` sends for this policy. */
function applyInput(
  yaml: string,
  project: string = randomUUID(),
): ProjectApply {
  const compiled = compilePolicies([{ name: "rules", text: yaml }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  if (compiled.document.version < 4) throw new Error("Expected evidence");
  const { document } = compiled;
  const { contract, shape } = (
    document as {
      evidence: Record<string, { contract: string; shape: object }>;
    }
  ).evidence.approval!;
  const digest = createHash("sha256").update(yaml).digest("hex");
  return {
    yaml,
    policy_revision: 1,
    declarations: { project_id: project, agents: [] },
    intended: {
      project_id: project,
      project: "Shop",
      revision: createHash("sha256")
        .update(project + yaml)
        .digest("hex"),
      policy_revision: digest,
      files: [],
      contracts: {
        revisions: [
          {
            digest: contract,
            name: "approval",
            surface: "evidence",
            dialect: 1,
            shape,
          },
        ],
        bindings: [
          {
            target: "evidence:approval",
            surface: "evidence",
            contract_digest: contract,
          },
        ],
      },
      evidence: evidencePins(document),
    },
    machine: {
      id: randomUUID(),
      runtime: "claude-code",
      expected_credential: null,
    },
  } as ProjectApply;
}

async function publish(
  w: TestWorkspace,
  input: ProjectApply,
  takeover = false,
) {
  return withWorkspace(w.owner, w.id, async (context) => {
    const plan = await previewPolicyFile(context, DEV, input.yaml, input);
    return applyProject(context, DEV, {
      ...input,
      file_digest: plan.fileDigest,
      policy_revision: plan.policyRevision,
      ...(takeover ? { replace_live: true } : {}),
    });
  });
}

/** A workspace that trusts CI, with this policy published and a machine on it. */
async function connected(
  options: Parameters<typeof policy>[0] = {},
): Promise<Connected> {
  const w = await createWorkspace();
  const verifier = await verifierFor(w);
  const input = applyInput(policy(options));
  const { enrollment } = await publish(w, input);
  return {
    w,
    input,
    verifier,
    credential: enrollment!.credential!,
    contract: input.intended.evidence!.bindings[0]!.contract_digest,
    project: input.intended.project_id,
  };
}

type Sent = {
  claims?: Record<string, unknown>;
  body?: Record<string, unknown>;
  key?: Parameters<typeof jwt>[1];
};

/** One job's submission for `value`, on the branch named as it. */
function job(c: Connected, value: string, { claims, body, key }: Sent = {}) {
  const sha = randomBytes(20).toString("hex");
  const token = jwt(
    actionsClaims(c.w.id, {
      sha,
      ref: `refs/heads/${value}`,
      run_id: String(Math.floor(Math.random() * 1e12)),
      ...claims,
    }),
    key,
  );
  const sent = {
    workspace: c.w.id,
    environment: DEV,
    evidence: "approval",
    commit: sha,
    contract: c.contract,
    value: { status: "approved" },
    subject: { key: "issue", value },
    ...body,
  };
  return {
    send: () => ingestEvidence(token, sent, issuer.keys),
    sent,
    token,
  };
}
const submit = (c: Connected, value: string, sent: Sent = {}) =>
  job(c, value, sent).send();

/** The rejection code, or "stored". */
async function outcome(promise: Promise<unknown>) {
  try {
    await promise;
    return "stored";
  } catch (error) {
    if (error instanceof EvidenceError) return error.code;
    throw error;
  }
}

const asking = (c: Connected, over: object) => ({
  workspace_revision: c.input.intended.revision,
  gate: "approved",
  requirement: "0",
  ...over,
});
const aboutKey = (value: string) => ({
  feature: EVIDENCE_KEYED_FEATURE,
  key_value: value,
});
const ask = (c: Connected, over: object) =>
  withRuntime(c.credential, "evidence:read", (context) =>
    runtimeEvidenceStatus(context, asking(c, over)),
  );
const reason = async (c: Connected, value: string) =>
  (await ask(c, aboutKey(value))).reason_code;

/** Moves what is stored back in time: only the database's clock dates it. */
const age = (c: Connected, seconds: number) =>
  admin.query(
    `UPDATE nodrail.contract_events
     SET received_at = received_at - make_interval(secs => $2)
     WHERE workspace_id = $1`,
    [c.w.id, seconds],
  );

describe("evidence about a key", () => {
  let c: Connected;
  beforeAll(async () => {
    c = await connected();
  });

  test("opens the gate for the key it is about, and no other", async () => {
    expect(await reason(c, "ENG-1")).toBe("no_event");
    const stored = await submit(c, "ENG-1");
    expect(stored).toMatchObject({
      subject: "key.issue",
      validation: "valid",
      replayed: false,
    });
    expect(await ask(c, aboutKey("ENG-1"))).toMatchObject({
      met: true,
      reason_code: "met",
      event_id: stored.id,
      verifier: { name: "ci" },
      feature: EVIDENCE_KEYED_FEATURE,
    });
    expect(await reason(c, "ENG-2")).toBe("no_event");
    // Compared exactly, case included.
    expect(await reason(c, "eng-1")).toBe("no_event");
  });

  test("keeps the value only as a digest, and no revision", async () => {
    const { id } = await submit(c, "ENG-77");
    const [row] = await admin.query(
      `SELECT subject_key, subject_value_digest, subject_revision, project_id
       FROM nodrail.contract_events WHERE id = $1`,
      [id],
    );
    expect(row).toMatchObject({
      subject_key: "issue",
      subject_value_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      subject_revision: null,
      project_id: null,
    });
    expect(row.subject_value_digest).not.toBe(
      createHash("sha256").update("ENG-77").digest("hex"),
    );
  });

  test("the latest decides: a later refusal shuts it, a later approval opens it", async () => {
    await submit(c, "ENG-3");
    await submit(c, "ENG-3", { body: { value: { status: "refused" } } });
    expect(await reason(c, "ENG-3")).toBe("where_unmet");
    await submit(c, "ENG-3", { body: { value: { status: "nonsense" } } });
    expect(await reason(c, "ENG-3")).toBe("invalid");
    await submit(c, "ENG-3");
    expect(await reason(c, "ENG-3")).toBe("met");
  });

  test("a person's token reads the same answer", async () => {
    await submit(c, "ENG-4");
    const status = await withWorkspace(c.w.owner, c.w.id, (context) =>
      evidenceStatus(context, asking(c, aboutKey("ENG-4"))),
    );
    expect(status).toMatchObject({ met: true });
  });

  test("a hook that doesn't say it reads keys is never told it is met", async () => {
    await submit(c, "ENG-5");
    await expect(ask(c, { subject: EMPTY_TREE })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test.each([
    [
      "a revision for a key",
      { subject: EMPTY_TREE, feature: "evidence.keyed" },
    ],
    ["nothing to read", {}],
    ["nothing but the feature", { feature: "evidence.keyed" }],
    ["a value without the feature", { key_value: "ENG-1" }],
    ["both", { ...aboutKey("ENG-1"), subject: EMPTY_TREE }],
    ["another feature", { ...aboutKey("ENG-1"), feature: "evidence.other" }],
    ["a value no key has", aboutKey("ENG 1")],
    ["a condition of its own", { ...aboutKey("ENG-1"), max_age_seconds: 9 }],
  ])("a question with %s gets no answer", async (_, over) => {
    await expect(ask(c, over)).rejects.toBeInstanceOf(AppError);
  });

  describe("who may say so", () => {
    const refused = (value: string, sent: Sent) =>
      outcome(submit(c, value, sent));

    test("only the verifier's repository, workflow and signature", async () => {
      const at = "ENG-20";
      expect(await refused(at, { claims: { repository_id: "999" } })).toBe(
        "verifier-unknown",
      );
      expect(
        await refused(at, {
          claims: {
            job_workflow_ref:
              "acme/ci/.github/workflows/other.yml@refs/heads/main",
          },
        }),
      ).toBe("verifier-unknown");
      expect(
        await refused(at, {
          claims: { job_workflow_ref: WORKFLOW.replace("main", at) },
        }),
      ).toBe("verifier-unknown");
      expect(await refused(at, { key: { key: forger.privateKey } })).toBe(
        "token-invalid",
      );
      expect(await reason(c, at)).toBe("no_event");
    });

    test("a token from the past or the future is refused", async () => {
      for (const claims of [
        { iat: now() - 3600, nbf: now() - 3600, exp: now() - 3000 },
        { iat: now() - 3600, nbf: now() - 3600, exp: now() + 300 },
        { iat: now() + 3600, nbf: now() + 3600, exp: now() + 7200 },
      ])
        expect(await refused("ENG-21", { claims })).toBe("token-invalid");
      expect(await reason(c, "ENG-21")).toBe("no_event");
    });

    test("a key read from a branch is the token's own, or refused", async () => {
      const on = (ref: string) => ({ claims: { ref } });
      expect(await refused("ENG-22", on("refs/heads/ENG-23"))).toBe(
        "key-mismatch",
      );
      expect(await refused("ENG-22", on("refs/heads/main"))).toBe(
        "key-mismatch",
      );
      expect(await refused("ENG-22", on("refs/heads/ENG-220"))).toBe(
        "key-mismatch",
      );
      expect(await reason(c, "ENG-22")).toBe("no_event");
      expect(await refused("ENG-22", on("refs/heads/feat/ENG-22-cart"))).toBe(
        "stored",
      );
    });

    test("a tag isn't a branch, whatever it is called", async () => {
      const tagged = await connected();
      await revokeIt(tagged);
      await verifierFor(tagged.w, { allowed_refs: [] });
      expect(
        await outcome(
          submit(tagged, "ENG-24", { claims: { ref: "refs/tags/ENG-24" } }),
        ),
      ).toBe("key-mismatch");
      // As long as `refs/heads/`, so cutting the prefix off blind gives ENG-24.
      expect(
        await outcome(
          submit(tagged, "ENG-24", { claims: { ref: "refs/tags/xENG-24" } }),
        ),
      ).toBe("key-mismatch");
    });

    test.each([
      "ENG 1",
      "ENG-1\n",
      "ENG-1\u0000",
      "../ENG-1",
      "ENG-1'; DROP TABLE x",
      "ЕNG-1",
      "ENG-1%",
      "",
      "E".repeat(129),
    ])("a value a key can't have is refused: %j", async (value) => {
      expect(
        await refused(value, { claims: { ref: "refs/heads/ENG-1" } }),
      ).toBe("invalid-input");
    });

    test("says which key, as the evidence is declared", async () => {
      expect(await refused("ENG-25", { body: { subject: undefined } })).toBe(
        "subject-mismatch",
      );
      expect(
        await refused("ENG-25", {
          body: { subject: { key: "team", value: "ENG-25" } },
        }),
      ).toBe("subject-mismatch");
    });

    test("a replayed token stores nothing more, and another body is refused", async () => {
      const sent = job(c, "ENG-26");
      const first = await sent.send();
      const again = await sent.send();
      expect(again).toMatchObject({ id: first.id, replayed: true });
      const other = {
        ...sent.sent,
        value: { status: "refused" },
      };
      expect(
        await outcome(ingestEvidence(sent.token, other, issuer.keys)),
      ).toBe("token-replayed");
    });

    test("a revoked verifier's evidence stops counting", async () => {
      const revoked = await connected();
      await submit(revoked, "ENG-1");
      expect(await reason(revoked, "ENG-1")).toBe("met");
      await revokeIt(revoked);
      expect(await reason(revoked, "ENG-1")).toBe("verifier_revoked");
      expect(await outcome(submit(revoked, "ENG-1"))).toBe("verifier-unknown");
    });
  });
});

const revokeIt = (c: Connected) =>
  withWorkspace(c.w.owner, c.w.id, (context) =>
    revokeVerifier(context, c.verifier),
  );

test("a key no branch gives is the job's own word, within its pattern", async () => {
  const c = await connected({ from: "[env:ISSUE]", pattern: "[A-Z]+-[0-9]+" });
  const on = { claims: { ref: "refs/heads/main" } };
  expect(await outcome(submit(c, "ENG-9", on))).toBe("stored");
  expect(await reason(c, "ENG-9")).toBe("met");
  expect(await outcome(submit(c, "other", on))).toBe("key-mismatch");
});

test("one run speaks for several values, once for each", async () => {
  const c = await connected({ from: "[env:ISSUE]" });
  const sha = "d".repeat(40);
  const same = {
    claims: { ref: "refs/heads/main", run_id: "79", sha },
    body: { commit: sha },
  };
  const about = (value: string) =>
    submit(c, value, {
      ...same,
      body: { ...same.body, subject: { key: "issue", value } },
    });
  const first = await about("ENG-1");
  const second = await about("ENG-2");
  expect(second).toMatchObject({ replayed: false });
  expect(second.id).not.toBe(first.id);
  expect(await about("ENG-1")).toMatchObject({ id: first.id, replayed: true });
  expect(await reason(c, "ENG-1")).toBe("met");
  expect(await reason(c, "ENG-2")).toBe("met");
});

describe("a key declared more strictly since", () => {
  /** The same project, publishing this policy next. */
  async function republished(c: Connected, next: Parameters<typeof policy>[0]) {
    const input = applyInput(policy(next), c.project);
    const { enrollment } = await publish(c.w, input);
    return { ...c, input, credential: enrollment!.credential! };
  }
  const main = { claims: { ref: "refs/heads/main" } };

  test("what a job said before only counts if it could say it now", async () => {
    const before = await connected({ from: "[env:ISSUE]" });
    await submit(before, "ENG-1", main);
    await submit(before, "ENG-2");
    expect(await reason(before, "ENG-1")).toBe("met");
    const after = await republished(before, {});
    expect(after.contract).toBe(before.contract);
    expect(await reason(after, "ENG-1")).toBe("key_mismatch");
    // Sent from the issue's own branch, as the key asks now.
    expect(await reason(after, "ENG-2")).toBe("met");
    await submit(after, "ENG-1");
    expect(await reason(after, "ENG-1")).toBe("met");
  });

  test("the latest still decides: an older one it could say doesn't open it", async () => {
    const before = await connected({ from: "[env:ISSUE]" });
    await submit(before, "ENG-1");
    await submit(before, "ENG-1", {
      ...main,
      body: { value: { status: "refused" } },
    });
    const after = await republished(before, {});
    expect(await reason(after, "ENG-1")).toBe("key_mismatch");
  });

  test("a stricter pattern is held to what is stored too", async () => {
    const before = await connected({ from: "[env:ISSUE]" });
    await submit(before, "other", main);
    const after = await republished(before, {
      from: "[env:ISSUE]",
      pattern: "[A-Z]+-[0-9]+",
    });
    expect(await reason(after, "other")).toBe("key_mismatch");
  });
});

test("pins with no published policy behind them say so, and answer nothing", async () => {
  const c = await connected();
  await submit(c, "ENG-1");
  await admin.query(
    `UPDATE nodrail.policy_versions SET managed_revision = $2
     WHERE workspace_id = $1 AND managed_project_id = $3`,
    [c.w.id, "0".repeat(64), c.project],
  );
  await admin.query(
    `DELETE FROM nodrail.policy_workspace_locks WHERE workspace_id = $1`,
    [c.w.id],
  );
  expect(await outcome(submit(c, "ENG-1"))).toBe("policy-unpublished");
  await expect(
    withWorkspace(c.w.owner, c.w.id, (context) =>
      evidenceStatus(context, asking(c, aboutKey("ENG-1"))),
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a value's digest is one workspace's, project's and key's", () => {
  const at = { workspaceId: "w", projectId: "p", key: "k", value: "v" };
  const digests = [
    at,
    { ...at, workspaceId: "w2" },
    { ...at, projectId: "p2" },
    { ...at, key: "k2" },
    { ...at, value: "v2" },
  ].map(keyValueDigest);
  expect(new Set(digests).size).toBe(digests.length);
});

describe("age and count", () => {
  test("an age is this server's clock, not what the job or the hook says", async () => {
    const c = await connected({ history: "      max_age: 1h\n" });
    await submit(c, "ENG-1");
    await age(c, 3500);
    expect(await reason(c, "ENG-1")).toBe("met");
    await age(c, 200);
    expect(await reason(c, "ENG-1")).toBe("no_event");
    await submit(c, "ENG-1");
    expect(await reason(c, "ENG-1")).toBe("met");
  });

  test("the same receipt sent twice doesn't make it newer", async () => {
    const c = await connected({ history: "      max_age: 1h\n" });
    const run = { run_id: "77", sha: "a".repeat(40) };
    const same = { claims: run, body: { commit: run.sha } };
    const first = await submit(c, "ENG-1", same);
    await age(c, 4000);
    // A fresh token for the same run and receipt: still the one stored.
    expect(await submit(c, "ENG-1", same)).toMatchObject({
      id: first.id,
      replayed: true,
    });
    expect(await reason(c, "ENG-1")).toBe("no_event");
  });

  test("a count is passes in a row, each receipt once", async () => {
    const c = await connected({ history: "      count: 2\n" });
    const run = { run_id: "78", sha: "b".repeat(40) };
    const same = { claims: run, body: { commit: run.sha } };
    await submit(c, "ENG-1", same);
    await submit(c, "ENG-1", same);
    expect(await reason(c, "ENG-1")).toBe("too_few");
    // Another issue's never adds to it.
    await submit(c, "ENG-2");
    expect(await reason(c, "ENG-1")).toBe("too_few");
    await submit(c, "ENG-1");
    expect(await ask(c, aboutKey("ENG-1"))).toMatchObject({
      met: true,
      feature: EVIDENCE_KEYED_FEATURE,
    });
    await submit(c, "ENG-1", { body: { value: { status: "refused" } } });
    expect(await reason(c, "ENG-1")).toBe("where_unmet");
    await submit(c, "ENG-1");
    expect(await reason(c, "ENG-1")).toBe("too_few");
    await submit(c, "ENG-1");
    expect(await reason(c, "ENG-1")).toBe("met");
  });

  test("the passes counted are inside the age", async () => {
    const c = await connected({
      history: "      max_age: 1h\n      count: 2\n",
    });
    await submit(c, "ENG-1");
    await age(c, 4000);
    await submit(c, "ENG-1");
    expect(await reason(c, "ENG-1")).toBe("too_few");
    await submit(c, "ENG-1");
    expect(await reason(c, "ENG-1")).toBe("met");
  });

  test("about a revision, both are read too, and an older hook is never told it is met", async () => {
    const c = await connected({
      subject: "revision",
      history: "      max_age: 1h\n      count: 2\n",
    });
    const sha = "c".repeat(40);
    const send = (run_id: string) =>
      submit(c, "main", {
        claims: { sha, run_id },
        body: { commit: sha, subject: undefined },
      });
    const { subject } = await send("1");
    const asked = { feature: EVIDENCE_KEYED_FEATURE, subject };
    expect(await ask(c, asked)).toMatchObject({ reason_code: "too_few" });
    await send("2");
    expect(await ask(c, asked)).toMatchObject({ met: true });
    await expect(ask(c, { subject })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await age(c, 4000);
    expect(await ask(c, asked)).toMatchObject({ reason_code: "no_event" });
    expect(
      await outcome(
        submit(c, "main", {
          body: { subject: { key: "issue", value: "ENG-1" } },
        }),
      ),
    ).toBe("subject-mismatch");
  });
});

describe("whose evidence it is", () => {
  test("another workspace's never answers, and its token is refused here", async () => {
    const [mine, theirs] = [await connected(), await connected()];
    await submit(theirs, "ENG-1");
    expect(await reason(mine, "ENG-1")).toBe("no_event");
    const { token } = job(theirs, "ENG-1");
    const sent = { ...job(mine, "ENG-1").sent };
    expect(await outcome(ingestEvidence(token, sent, issuer.keys))).toBe(
      "audience-mismatch",
    );
  });

  test("another project's never answers; when both read it the job says which", async () => {
    const first = await connected();
    const { w } = first;
    const input = applyInput(policy());
    const { enrollment } = await publish(w, input, true);
    const second: Connected = {
      ...first,
      input,
      credential: enrollment!.credential!,
      project: input.intended.project_id,
    };
    const about = (project?: string) => ({
      body: { subject: { key: "issue", value: "ENG-1", project } },
    });
    expect(await outcome(submit(first, "ENG-1", about()))).toBe(
      "project-required",
    );
    expect(await outcome(submit(first, "ENG-1", about(randomUUID())))).toBe(
      "subject-mismatch",
    );
    expect(await outcome(submit(first, "ENG-1", about(first.project)))).toBe(
      "stored",
    );
    expect(await reason(second, "ENG-1")).toBe("no_event");
    expect(await outcome(submit(second, "ENG-1", about(second.project)))).toBe(
      "stored",
    );
    expect(await reason(second, "ENG-1")).toBe("met");
  });
});

test("the same lock in two projects doesn't say whose value it is, so it answers nothing", async () => {
  const c = await connected();
  await submit(c, "ENG-1");
  const asPerson = () =>
    withWorkspace(c.w.owner, c.w.id, (context) =>
      evidenceStatus(context, asking(c, aboutKey("ENG-1"))),
    );
  expect(await asPerson()).toMatchObject({ met: true });
  const twin = applyInput(c.input.yaml);
  twin.intended.revision = c.input.intended.revision;
  await publish(c.w, twin, true);
  await expect(asPerson()).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("applying the same revision again finds its pins as they were", async () => {
  const c = await connected({ history: "      max_age: 1h\n      count: 2\n" });
  await expect(
    publish(c.w, {
      ...c.input,
      machine: {
        ...c.input.machine!,
        id: randomUUID(),
      },
    }),
  ).resolves.toMatchObject({ enrollment: expect.anything() });
});
