// A gate's requirement on a saved query, counted by the control plane for a
// connected project (feature `gate.query`): over the finished steps that
// hosts of that workspace, environment and project sent, whatever the caller
// names. A count past its bounds is never given in part.
import { createHash, randomUUID } from "node:crypto";
import { isAccountable } from "@nodrail/sdk";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GET as capabilities } from "@/app/api/v1/runtime/capabilities/route";
import { GET as statusRoute } from "@/app/api/v1/runtime/queries/status/route";
import type { ProjectApply } from "@/contracts/v1/project-apply";
import { withRuntime, withWorkspace } from "@/server/db/context";
import { applyProject } from "@/server/modules/policies/project-apply";
import { applyRetention } from "@/server/maintenance/retention";
import { previewPolicyFile } from "@/server/modules/policies/rule-files";
import { submitAction } from "@/server/modules/runtime";
import { enterRun, recordStep } from "@/server/modules/runs/steps";
import { noteSessionRef } from "@/server/modules/usage/sessions";
import {
  GATE_COUNT_BOUNDS,
  countSteps,
  gateHistory,
} from "@/server/modules/steps/gate-query";
import { ENV, publish } from "./runs-world";
import {
  admin,
  createWorkspace,
  readerToken,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE], share: cloud }
      team: { from: [env:TEAM], share: cloud }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
    spent: { measures: ["sum(usage.usd)"], since: 7d }
- rule: Push
  agent: support
  command: { prefix: git push }
  effect: allow
- gate: Shipped before a push
  id: shipped-push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
    - { query: spent, where: { "sum(usage.usd)": { min: 1 } } }
`;
const POLICY = createHash("sha256").update(RULES).digest("hex");
const REVISION = "a".repeat(64);
const REF = "b".repeat(32);

/** A project applied to an environment, with one machine's credential. */
async function enroll(
  w: TestWorkspace,
  projectId: string = randomUUID(),
  environment = ENV,
) {
  const input: ProjectApply = {
    yaml: RULES,
    policy_revision: 1,
    declarations: {
      project_id: projectId,
      agents: [
        { key: "reviewer", description: null },
        { key: "support", description: null },
      ],
    },
    intended: {
      project_id: projectId,
      project: "Support",
      revision: REVISION,
      policy_revision: POLICY,
      files: [],
    },
    machine: {
      id: randomUUID(),
      runtime: "claude-code",
      expected_credential: null,
    },
  };
  return withWorkspace(w.owner, w.id, async (context) => {
    const plan = await previewPolicyFile(context, environment, RULES, input);
    expect(plan.issues).toEqual([]);
    const { enrollment } = await applyProject(context, environment, {
      ...input,
      file_digest: plan.fileDigest,
      policy_revision: plan.policyRevision,
    });
    return {
      projectId,
      token: enrollment!.credential!,
      installationId: enrollment!.installationId,
    };
  });
}

/** The reviewer's finished step, as a hook sends it. */
async function reviewed(
  token: string,
  issue: string | null,
  {
    verdict = "ship",
    usd,
    key = `run-${randomUUID()}`,
    counts = issue ? { issue } : {},
    ...sent
  }: {
    verdict?: string;
    usd?: number;
    age?: unknown;
    /** The run, to send several steps of one. */
    key?: string;
    /** The keys the step counts for; null as a hook without them sends it. */
    counts?: Record<string, string> | null;
  } = {},
) {
  const run = { key, ...(issue ? { keys: { issue } } : {}) };
  const step = { id: randomUUID(), agent: "reviewer" };
  const send = (body: object) =>
    withRuntime(token, "decisions:write", (context) =>
      recordStep(context, {
        policy_digest: POLICY,
        agent: step.agent,
        run,
        step,
        ...body,
      }),
    );
  await send({ event: "started" });
  await send({
    event: "finished",
    ...(counts ? { step_keys: counts } : {}),
    ...sent,
    receipt: {
      text: `\`\`\`nodrail-receipt\nverdict: ${verdict}${usd === undefined ? "" : `\nusd: ${usd}\ntokens: 1`}\n\`\`\``,
    },
  });
}

const asked = (overrides: Record<string, string | undefined> = {}) => ({
  policy_digest: POLICY,
  workspace_revision: REVISION,
  gate: "shipped-push",
  requirement: "0",
  value: "ENG-1",
  ...overrides,
});

async function status(
  token: string,
  overrides: Record<string, string | undefined> = {},
) {
  const query = Object.entries(asked(overrides)).filter(
    (pair): pair is [string, string] => pair[1] !== undefined,
  );
  const response = await statusRoute(
    new NextRequest(
      `https://gate.test/api/v1/runtime/queries/status?${new URLSearchParams(query)}`,
      { headers: { authorization: `Bearer ${token}` } },
    ),
    { params: Promise.resolve({}) },
  );
  const body = await response.json();
  if (!response.ok) return `${response.status} ${body.error.code}`;
  // Every answer says which requirement it is of.
  const { asked: of, ...count } = body;
  const { workspace_revision: _revision, value, ...named } = asked(overrides);
  expect(of).toEqual({
    ...named,
    requirement: Number(named.requirement),
    value: value ?? null,
  });
  // A count for a key's value says how many of its runs' steps it leaves out.
  expect("uncounted" in count).toBe(
    count.values !== null && value !== undefined,
  );
  if (count.uncounted === 0) delete count.uncounted;
  return count;
}

const bounds = { ...GATE_COUNT_BOUNDS };
afterEach(() => {
  Object.assign(GATE_COUNT_BOUNDS, bounds);
  vi.restoreAllMocks();
});

describe("what a project's count holds", () => {
  test("the steps every machine of the project sent, by the run's key", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    const b = await enroll(w, a.projectId);
    expect(b.installationId).not.toBe(a.installationId);
    await reviewed(a.token, "ENG-1");
    await reviewed(a.token, "ENG-1", { verdict: "hold" });
    await reviewed(a.token, null);
    expect(await status(b.token)).toEqual({ values: { count: 1 } });
    expect(await status(b.token, { value: "ENG-2" })).toEqual({
      values: { count: 0 },
    });
  });

  test("a run's key stays the first one sent, and its steps with it", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const key = "one-run";
    await reviewed(token, "ENG-1", { key });
    // A hook before 0.18.0 could send another value for the same run.
    await reviewed(token, "ENG-2", { key, counts: null });
    const [run] = await admin.query(
      `SELECT keys FROM nodrail.runs WHERE workspace_id = $1`,
      [w.id],
    );
    expect(run.keys).toEqual({ issue: "ENG-1" });
    expect(await status(token)).toEqual({ values: { count: 1 }, uncounted: 1 });
    expect(await status(token, { value: "ENG-2" })).toEqual({
      values: { count: 0 },
    });
  });

  describe("a run the server refused a report of", () => {
    /** A finish no row can hold, in the run. */
    const refused = (token: string, key: string, issue: string | null) =>
      expect(
        withRuntime(token, "decisions:write", (context) =>
          recordStep(context, {
            policy_digest: POLICY,
            agent: "reviewer",
            run: { key, ...(issue ? { keys: { issue } } : {}) },
            step: { id: "review\0", agent: "reviewer" },
            event: "finished",
          }),
        ),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    test("counts the steps started after it, not the ones before", async () => {
      const { token } = await enroll(await createWorkspace());
      const key = "one-run";
      await reviewed(token, "ENG-1", { key });
      await reviewed(token, "ENG-1", { key, counts: {} });
      await refused(token, key, "ENG-1");
      expect(await status(token)).toEqual({
        values: { count: 0 },
        uncounted: 1,
        unrecorded: 1,
      });
      await reviewed(token, "ENG-1", { key });
      expect(await status(token)).toEqual({
        values: { count: 1 },
        uncounted: 1,
        unrecorded: 1,
      });
    });

    test("leaves out the earlier steps of every run of the same value, and of no other", async () => {
      const w = await createWorkspace();
      const a = await enroll(w);
      const b = await enroll(w, a.projectId);
      await reviewed(a.token, "ENG-1");
      await reviewed(a.token, "ENG-2");
      await reviewed(b.token, "ENG-1", { key: "second", verdict: "hold" });
      await refused(b.token, "second", "ENG-1");
      expect(await status(a.token)).toEqual({
        values: { count: 0 },
        unrecorded: 1,
      });
      // Another issue's stand.
      expect(await status(a.token, { value: "ENG-2" })).toEqual({
        values: { count: 1 },
      });
      await reviewed(a.token, "ENG-1");
      expect(await status(a.token)).toEqual({
        values: { count: 1 },
        unrecorded: 1,
      });
      // What another project's run misses says nothing of this one's.
      await admin.query(
        `UPDATE nodrail.installations SET enrollment_project_id = $1 WHERE id = $2`,
        [randomUUID(), b.installationId],
      );
      expect(await status(a.token)).toEqual({ values: { count: 2 } });
    });

    test("without a key, leaves out only its own earlier steps", async () => {
      const { token } = await enroll(await createWorkspace());
      const spent = { requirement: "1", value: undefined };
      await reviewed(token, null, { key: "one", usd: 2 });
      await reviewed(token, null, { key: "two", usd: 3 });
      await refused(token, "one", null);
      expect(await status(token, spent)).toEqual({
        values: { "sum(usage.usd)": 3 },
        unrecorded: 1,
      });
    });

    test("a step whose start the server never saw doesn't count", async () => {
      const w = await createWorkspace();
      const { token } = await enroll(w);
      await reviewed(token, "ENG-1", { key: "one-run" });
      await admin.query(
        `UPDATE nodrail.run_steps SET started_seq = NULL, started_at = NULL WHERE workspace_id = $1`,
        [w.id],
      );
      expect(await status(token)).toEqual({
        values: { count: 0 },
        unrecorded: 1,
      });
    });
  });

  test("a step for the keys it was started under, not its run's", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const key = "one-run";
    await reviewed(token, "ENG-1", { key, counts: {} });
    await reviewed(token, "ENG-1", { key, verdict: "hold", counts: {} });
    expect(await status(token)).toEqual({ values: { count: 0 }, uncounted: 1 });
    await reviewed(token, "ENG-1", { key });
    expect(await status(token)).toEqual({ values: { count: 1 }, uncounted: 1 });
  });

  test("a step's keys as first sent: a resent finish doesn't change them", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const run = { key: "one-run", keys: { issue: "ENG-1" } };
    const step = { id: "s1", agent: "reviewer" };
    const send = (body: object) =>
      withRuntime(token, "decisions:write", (context) =>
        recordStep(context, {
          policy_digest: POLICY,
          agent: step.agent,
          run,
          step,
          ...body,
        }),
      );
    const finish = (issue: string) =>
      send({
        event: "finished",
        step_keys: { issue },
        receipt: { text: "```nodrail-receipt\nverdict: ship\n```" },
      });
    await send({ event: "started" });
    await finish("ENG-1");
    await finish("ENG-2");
    expect(await status(token)).toMatchObject({ values: { count: 1 } });
    expect(await status(token, { value: "ENG-2" })).toMatchObject({
      values: { count: 0 },
    });
  });

  test("a resent receipt counts only for what both finishes named", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const run = { key: "one-run", keys: { issue: "ENG-1" } };
    const finish = (id: string, step_keys: object, text: string) =>
      withRuntime(token, "decisions:write", (context) =>
        recordStep(context, {
          policy_digest: POLICY,
          agent: "reviewer",
          run,
          step: { id, agent: "reviewer" },
          event: "finished",
          step_keys,
          receipt: { text },
        }),
      );
    // As a finish whose declared receipt couldn't be used is kept.
    const unusable = (id: string) =>
      admin.query(
        `UPDATE nodrail.run_steps
         SET receipt = receipt || '{"stale": true}', verdict = NULL
         WHERE workspace_id = $1 AND step_key = $2`,
        [w.id, id],
      );
    const good = "```nodrail-receipt\nverdict: ship\n```";
    for (const [id, again] of [
      ["same", { issue: "ENG-1" }],
      ["other", { issue: "ENG-2" }],
      ["none", {}],
    ] as const) {
      await finish(id, { issue: "ENG-1" }, "no receipt");
      await unusable(id);
      await finish(id, again, good);
    }
    const kept = await admin.query(
      `SELECT step_key, keys FROM nodrail.run_steps
       WHERE workspace_id = $1 ORDER BY step_key`,
      [w.id],
    );
    expect(kept).toEqual([
      { step_key: "none", keys: {} },
      { step_key: "other", keys: {} },
      { step_key: "same", keys: { issue: "ENG-1" } },
    ]);
  });

  test("a run or a session named again keeps its first value, and takes new keys", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const name = (issue: string, more: object = {}) =>
      withRuntime(token, "decisions:write", async (context) => {
        const { runId } = await enterRun(
          context,
          { key: "r", keys: { issue, ...more } },
          false,
        );
        await noteSessionRef(
          { ...context, userId: null, projectId: null, runId },
          { runRef: REF, session: REF, keys: { issue, ...more } },
        );
      });
    const kept = async (table: "runs" | "run_sessions") =>
      (
        await admin.query(
          `SELECT keys FROM nodrail.${table} WHERE workspace_id = $1`,
          [w.id],
        )
      )[0].keys;
    await name("ENG-1");
    await name("ENG-2", { team: "a" });
    expect(await kept("runs")).toEqual({ issue: "ENG-1", team: "a" });
    expect(await kept("run_sessions")).toEqual({ issue: "ENG-1", team: "a" });
  });

  test("a run an older hook moved counts each step for its own value only", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const key = "moved";
    await reviewed(token, "ENG-1", { key, counts: null });
    // The server before this one kept the latest value.
    await admin.query(
      `UPDATE nodrail.runs SET keys = '{"issue": "ENG-2"}' WHERE workspace_id = $1`,
      [w.id],
    );
    // Upgraded, the machine names the run's first value, and no step's.
    await reviewed(token, "ENG-1", { key, counts: {} });
    for (const value of ["ENG-1", "ENG-2"])
      expect(await status(token, { value })).toMatchObject({
        values: { count: 0 },
      });
    expect(await status(token, { value: "ENG-2" })).toMatchObject({
      uncounted: 2,
    });
  });

  test("only keys the policy shares, and never on a start", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1", { counts: { issue: "ENG-1", other: "x" } });
    const [step] = await admin.query(
      `SELECT keys FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    );
    expect(step.keys).toEqual({ issue: "ENG-1" });
    await expect(
      withRuntime(token, "decisions:write", (context) =>
        recordStep(context, {
          policy_digest: POLICY,
          agent: "reviewer",
          run: { key: "r" },
          step: { id: "s", agent: "reviewer" },
          event: "started",
          step_keys: { issue: "ENG-1" },
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test("a sum, and null when no step has a value to add", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const spent = () => status(token, { requirement: "1", value: undefined });
    expect(await spent()).toEqual({ values: { "sum(usage.usd)": null } });
    await reviewed(token, "ENG-1", { usd: 1.25 });
    await reviewed(token, "ENG-2", { usd: 0.5 });
    expect(await spent()).toEqual({ values: { "sum(usage.usd)": 1.75 } });
  });

  test("nothing finished before the query's window", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1");
    await admin.query(
      `UPDATE nodrail.run_steps SET started_at = now() - interval '9 days',
              finished_at = now() - interval '8 days' WHERE workspace_id = $1`,
      [w.id],
    );
    expect(await status(token)).toEqual({ values: { count: 0 } });
  });
});

describe("a step that arrives late", () => {
  const DAY = 24 * 60 * 60;
  const times = async (w: TestWorkspace) => {
    const [step] = await admin.query(
      `SELECT started_at <= finished_at AS ordered,
              extract(epoch FROM now() - finished_at)::int AS age
       FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    );
    return step as { ordered: boolean; age: number };
  };

  test("counts from when it finished, not from when it arrived", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1", { age: 8 * DAY });
    expect(await status(token)).toEqual({ values: { count: 0 } });
    const { ordered, age } = await times(w);
    expect(ordered).toBe(true);
    expect(Math.abs(age - 8 * DAY)).toBeLessThan(60);
    await reviewed(token, "ENG-1", { age: 6 * DAY });
    expect(await status(token)).toEqual({ values: { count: 1 } });
  });

  test("without an age, from an older hook, counts from its arrival", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1");
    expect(await status(token)).toEqual({ values: { count: 1 } });
    expect((await times(w)).age).toBeLessThan(60);
  });

  test.each([
    -1,
    -8 * DAY,
    0.5,
    1e300,
    "60",
    null,
    { seconds: 1 },
    Number.MAX_SAFE_INTEGER,
  ])(
    "with an age that can't be read (%j) is kept, and is in no window",
    async (age) => {
      const w = await createWorkspace();
      const { token } = await enroll(w);
      await reviewed(token, "ENG-1", { age });
      expect(await status(token)).toEqual({ values: { count: 0 } });
      // Its date says when it arrived, and that nobody knows more.
      expect((await times(w)).age).toBeLessThan(60);
      // Kept like any other that just arrived.
      await applyRetention();
      const [step] = await admin.query(
        `SELECT undated, receipt ? 'findings' AS findings
         FROM nodrail.run_steps WHERE workspace_id = $1`,
        [w.id],
      );
      expect(step).toEqual({ undated: true, findings: true });
    },
  );

  test("keeps its findings as long as any other from its arrival", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1", { age: 89 * DAY });
    const findings = async () => {
      await applyRetention();
      const [step] = await admin.query(
        `SELECT receipt ? 'findings' AS kept FROM nodrail.run_steps
         WHERE workspace_id = $1`,
        [w.id],
      );
      return step.kept as boolean;
    };
    const arrived = (days: number) =>
      admin.query(
        `UPDATE nodrail.run_steps SET finished_at = finished_at - make_interval(days => $2),
                started_at = started_at - make_interval(days => $2),
                arrived_at = arrived_at - make_interval(days => $2)
         WHERE workspace_id = $1`,
        [w.id, days],
      );
    await arrived(80);
    expect(await findings()).toBe(true);
    await arrived(11);
    expect(await findings()).toBe(false);
  });

  test("the window is the database's, whatever this server's clock says", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1");
    await reviewed(token, "ENG-1", { age: 8 * DAY });
    const now = Date.now.bind(Date);
    for (const off of [30, -30]) {
      vi.spyOn(Date, "now").mockImplementation(() => now() + off * DAY * 1000);
      expect(await status(token)).toEqual({ values: { count: 1 } });
      vi.restoreAllMocks();
    }
  });
});

describe("whose steps count", () => {
  test("a revoked host's, until they leave the window", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    const b = await enroll(w, a.projectId);
    await reviewed(a.token, "ENG-1");
    await admin.query(
      `UPDATE nodrail.installation_credentials SET revoked_at = now() WHERE installation_id = $1`,
      [a.installationId],
    );
    expect(await status(b.token)).toEqual({ values: { count: 1 } });
  });

  test("never another workspace's, with the same project and key", async () => {
    const [one, two] = [await createWorkspace(), await createWorkspace()];
    const a = await enroll(one);
    const b = await enroll(two, a.projectId);
    await reviewed(a.token, "ENG-1");
    expect(await status(a.token)).toEqual({ values: { count: 1 } });
    expect(await status(b.token)).toEqual({ values: { count: 0 } });
  });

  test("never another project's in the same environment", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    await reviewed(a.token, "ENG-1");
    const other = randomUUID();
    const count = (projectId: string | null) =>
      withWorkspace(w.owner, w.id, async (context) => {
        const [{ id }] = await context.manager.query(
          `SELECT id FROM nodrail.environments WHERE workspace_id = $1 AND slug = $2`,
          [w.id, ENV],
        );
        return countSteps(
          {
            manager: context.manager,
            workspaceId: w.id,
            environmentId: id,
            projectId,
          },
          {
            agent: "reviewer",
            since: "7d",
            measures: ["count"],
            keys: { issue: "ENG-1" },
          },
        );
      });
    expect(await count(a.projectId)).toMatchObject({ values: { count: 1 } });
    expect(await count(other)).toEqual({ values: { count: 0 }, uncounted: 0 });
    // A host enrolled in no project reads only such hosts' steps.
    expect(await count(null)).toEqual({ values: { count: 0 }, uncounted: 0 });
  });

  test("never another environment's of the same project", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    await reviewed(a.token, "ENG-1");
    const [other] = await admin.query(
      `SELECT slug FROM nodrail.environments WHERE workspace_id = $1 AND slug <> $2 LIMIT 1`,
      [w.id, ENV],
    );
    const b = await enroll(w, a.projectId, other.slug);
    expect(await status(b.token)).toEqual({ values: { count: 0 } });
  });

  test("never a step a person reported with their own token", async () => {
    const w = await createWorkspace();
    const { token, projectId } = await enroll(w);
    await reviewed(token, "ENG-1");
    await admin.query(
      `INSERT INTO nodrail.reported_events
         (workspace_id, environment_id, user_id, project_id, project, host,
          machine, kind, trace_id, span_id, run_event, run, step, agent,
          occurred_at, keys, details)
       SELECT $1, e.id, $2, $3, 'Support', 'claude-code', repeat('a', 32),
              'run.event', repeat('a', 32), repeat('b', 16), 'step.finished',
              'forged', 'forged', 'reviewer', now(), '{"issue":"ENG-1"}',
              '{"verdict":"ship"}'
       FROM nodrail.environments e WHERE e.workspace_id = $1 AND e.slug = $4`,
      [w.id, w.owner.userId, projectId, ENV],
    );
    expect(await status(token)).toEqual({ values: { count: 1 } });
  });

  test("a project whose environment another took over isn't answered", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    await admin.query(
      `UPDATE nodrail.policy_versions SET managed_project_id = $2 WHERE workspace_id = $1`,
      [w.id, randomUUID()],
    );
    expect(await status(a.token)).toBe("409 RULE_CHANGED");
  });
});

describe("a preview of such a gate", () => {
  const warned = async (yaml: string) => {
    const w = await createWorkspace();
    const { warnings } = await withWorkspace(w.owner, w.id, (context) =>
      previewPolicyFile(context, ENV, yaml),
    );
    return warnings.filter(({ message }) => message.includes("version: 13"));
  };

  test("warns that an older hook would decide it, until the file asks for level 13", async () => {
    const [warning, ...more] = await warned(RULES);
    expect(more).toEqual([]);
    expect(warning).toMatchObject({
      line: RULES.split("\n").indexOf("- gate: Shipped before a push") + 1,
      message: expect.stringContaining("from its own machine's runs"),
    });
    expect(await warned(RULES.replace("version: 10", "version: 13"))).toEqual(
      [],
    );
  });
});

describe("who may ask, and for what", () => {
  test("a host's credential only: not a person's token, nor a revoked credential", async () => {
    const w = await createWorkspace();
    const { token, installationId } = await enroll(w);
    expect(await status(await readerToken(w))).toBe("401 UNAUTHENTICATED");
    expect(await status(token)).toEqual({ values: { count: 0 } });
    await admin.query(
      `UPDATE nodrail.installation_credentials SET revoked_at = now() WHERE installation_id = $1`,
      [installationId],
    );
    expect(await status(token)).toBe("401 UNAUTHENTICATED");
  });

  test("only a requirement the pinned policy has, with the value it takes", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    for (const unknown of [
      { gate: "another" },
      { requirement: "2" },
      { policy_digest: "b".repeat(64) },
      { workspace_revision: "b".repeat(64) },
    ])
      expect(await status(token, unknown)).toBe("404 NOT_FOUND");
    for (const unfit of [
      { value: undefined },
      { value: "" },
      { value: "a b" },
      { requirement: "1" },
      { requirement: "-1" },
      // Neither a project, a window nor the command is the caller's to send.
      { project: randomUUID() },
      { since: "90d" },
      { command: "git push" },
    ])
      expect(await status(token, unfit)).toBe("422 INVALID_INPUT");
  });

  test("the server lists gate.query and step.keys", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const response = await capabilities(
      new NextRequest("https://gate.test/api/v1/runtime/capabilities", {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    const { features } = await response.json();
    expect(features).toContain("gate.query");
    expect(features).toContain("step.keys");
  });
});

describe("a count past its bounds", () => {
  test("says there were too many steps, and gives no part of it", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    for (let each = 0; each < 3; each += 1) await reviewed(token, "ENG-1");
    GATE_COUNT_BOUNDS.steps = 3;
    expect(await status(token)).toEqual({ values: { count: 3 } });
    GATE_COUNT_BOUNDS.steps = 2;
    expect(await status(token)).toEqual({
      values: null,
      problem: "too_many_steps",
    });
  });

  test("says it ran out of time, and the transaction goes on", async () => {
    const w = await createWorkspace();
    const { token, projectId } = await enroll(w);
    GATE_COUNT_BOUNDS.ms = 0;
    expect(await status(token)).toEqual({ values: null, problem: "timeout" });
    // A statement Postgres itself stops: the count waits on a held lock.
    GATE_COUNT_BOUNDS.ms = 200;
    const holder = admin.createQueryRunner();
    await holder.startTransaction();
    await holder.query(`LOCK TABLE nodrail.run_steps IN ACCESS EXCLUSIVE MODE`);
    try {
      const said = await withRuntime(token, "policy:read", async (context) => {
        const counted = await countSteps(
          { ...context, projectId },
          { since: "7d", measures: ["count"] },
        );
        const [after] = await context.manager.query(
          `SELECT current_setting('statement_timeout') AS at`,
        );
        return { counted, limit: after.at };
      });
      expect(said).toEqual({
        counted: { values: null, problem: "timeout" },
        limit: "5s",
      });
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
  });
});

describe("a call this server decides itself", () => {
  test("counts an enrolled host's project", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    const b = await enroll(w, a.projectId);
    // A host's own credential doesn't submit calls unless it is given that.
    await admin.query(
      `UPDATE nodrail.installation_credentials
       SET scopes = array_append(scopes, 'actions:submit') WHERE installation_id = $1`,
      [b.installationId],
    );
    const pushed = (issue: string) =>
      withRuntime(b.token, "actions:submit", (context) =>
        submitAction(context, randomUUID(), {
          agent: "support",
          tool: "shell",
          operation: "command.run",
          resource: { kind: "command", id: "git push" },
          params: {},
          run: { key: `push-${randomUUID()}`, keys: { issue } },
        }),
      );
    expect((await pushed("ENG-1")).code).toBe("DENIED");
    await reviewed(a.token, "ENG-1", { usd: 2 });
    expect((await pushed("ENG-1")).code).toBe("READY");
    expect((await pushed("ENG-2")).code).toBe("DENIED");
  });

  test("counts all its gates' queries within one time", async () => {
    const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
    if (!compiled.ok || !isAccountable(compiled.document))
      throw new Error("the test's rules don't compile");
    const { document } = compiled;
    const needs = document.gates[0]!.queries!;
    expect(needs).toHaveLength(2);
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const limits: string[] = [];
    let counts = 0;
    // A database where each count takes 1.5 of the 2 seconds.
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.includes("statement_timeout")) limits.push(String(values[0]));
      if (!sql.includes("FROM matched")) return [];
      counts += 1;
      clock += 1_500;
      return [{ steps: 0, m0: 0 }];
    };
    const history = await gateHistory(
      {
        manager: { query } as never,
        workspaceId: randomUUID(),
        environmentId: randomUUID(),
        projectId: null,
      },
      document,
      (reader) => {
        for (const read of [
          ...needs.map((need) => need.read),
          { ...needs[0]!.read, since: "1d" },
        ])
          try {
            reader.answer(read, new Date(clock));
          } catch {
            // Only noted: nothing is counted yet.
          }
      },
    );
    expect(limits).toEqual(["2000ms", "500ms"]);
    expect(counts).toBe(2);
    expect(() =>
      history!.answer({ ...needs[0]!.read, since: "1d" }, new Date(clock)),
    ).toThrow("couldn't count it in time");
  });

  const push = (token: string, issue: string) =>
    withRuntime(token, "actions:submit", (context) =>
      submitAction(context, randomUUID(), {
        tool: "shell",
        operation: "command.run",
        resource: { kind: "command", id: "git push" },
        params: {},
        run: { key: `push-${randomUUID()}`, keys: { issue } },
      }),
    );
  const OWN = RULES.replace("  agent: support\n", "").replace(
    `    - { query: spent, where: { "sum(usage.usd)": { min: 1 } } }\n`,
    "",
  );
  const ship = async (token: string, counts?: object) => {
    const run = { key: "review", keys: { issue: "ENG-1" } };
    const step = { id: randomUUID(), agent: "reviewer" };
    const send = (body: object) =>
      withRuntime(token, "actions:submit", (context) =>
        recordStep(context, { run, step, ...body }),
      );
    await send({ event: "started" });
    await send({
      event: "finished",
      ...counts,
      receipt: { text: "```nodrail-receipt\nverdict: ship\n```" },
    });
  };
  const KEYED = { step_keys: { issue: "ENG-1" } };

  test("reads the same count for its gate", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, OWN);
    expect((await push(token, "ENG-1")).code).toBe("DENIED");
    // Sent without its keys, as a hook before 0.18.0 does, it counts for none.
    await ship(token);
    expect((await push(token, "ENG-1")).code).toBe("DENIED");
    await ship(token, KEYED);
    expect((await push(token, "ENG-1")).code).toBe("READY");
    expect((await push(token, "ENG-2")).code).toBe("DENIED");
  });

  test("holds it when the count is past its bounds", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, OWN);
    await ship(token, KEYED);
    GATE_COUNT_BOUNDS.ms = 0;
    expect((await push(token, "ENG-1")).code).toBe("DENIED");
  });
});
