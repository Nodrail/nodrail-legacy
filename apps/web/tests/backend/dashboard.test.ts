// One console (M6): the overview's dashboard and a run's whole page, read
// from what the earlier milestones record. Measured spend today and cost per
// surviving PR come through effectiveUsage(); active, idle and conflicting
// runs from live sessions and touches; stuck runs from idleness and loop
// guards' denials (Cloud's and the host's); stopped runs from stops. Every
// read keeps to its workspace, and measured spend keeps a session that still
// works from reading idle.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sessionRef } from "@nodrail/sdk";
import { NextRequest } from "next/server";
import { describe, expect, test, vi } from "vitest";
import { GET as dashboardRoute } from "@/app/api/v1/overview/dashboard/route";
import { GET as runOverviewRoute } from "@/app/api/v1/runs/[id]/overview/route";
import { DASHBOARD_LIST_LIMIT } from "@/contracts/v1/dashboard";
import { withRuntime, withWorkspace } from "@/server/db/context";
import { listActiveRuns } from "@/server/modules/coordination";
import {
  getOverviewDashboard,
  getRunOverview,
} from "@/server/modules/dashboard";
import { outcomeInsights } from "@/server/modules/outcomes/reads";
import { spendBreakdown } from "@/server/modules/usage/reads";
import { submitAction } from "@/server/modules/runtime";
import { admissionId } from "@/server/modules/runtime/admission";
import { runtimeCaller } from "@/server/modules/runtime/caller";
import { recordHostDecisions } from "@/server/modules/runtime/host-decisions";
import { getRun } from "@/server/modules/runs";
import { stopRun } from "@/server/modules/stops";
import { flagIdleSessions } from "@/server/maintenance/coordination";
import { asMaintenance } from "@/server/db/context";
import { runRefOf } from "@/server/modules/usage/sessions";
import { toWire } from "@/server/public-api/wire";
import { IdleSpend9999996000000 } from "@/server/db/migrations/9999996000000-IdleSpend";
import { UsageGrewAt9999996100000 } from "@/server/db/migrations/9999996100000-UsageGrewAt";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";
import { useIssuer } from "./oidc-issuer";
import { ago, DAY, pr, submitter, trusted } from "./outcomes-world";
import { call, ENV, publish } from "./runs-world";
import { CLAUDE_SESSION, fixture, sendMetrics, type Body } from "./usage-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  readerToken,
  useDatabase,
  type TestAgent,
  type TestWorkspace,
} from "./world";

useDatabase();
const issuer = useIssuer();
const submitOutcomes = submitter(issuer);

const getPrincipal = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/current", () => ({ getPrincipal }));

const POLICY = `- required_engine_version: 6
- rule: Publish
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  effect: allow
- guard: Same publication again
  id: no-repeats
  repeats: 2
  tool: outbox
  operation: publish
- guard: Same publication, and stop
  id: stop-repeats
  repeats: 2
  tool: outbox
  operation: retry
  then: stop_run
- rule: Retry
  tool: outbox
  operation: retry
  resource: { kind: mcp_tool, match: any }
  effect: allow
- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  limit: 200
  per: run
  across: run
`;

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const pathDigest = (path: string) =>
  createHash("sha256").update(path).digest("hex");

/** Inserts one row with these columns, as the milestone that owns it keeps it. */
async function insert(table: string, values: Record<string, unknown>) {
  const columns = Object.keys(values);
  await admin.query(
    `INSERT INTO nodrail.${table} (${columns.join(", ")})
     VALUES (${columns.map((_, at) => `$${at + 1}`).join(", ")})`,
    Object.values(values),
  );
}

/** A measured usage point of a session's: tokens or a cost, at a time. */
const measured = (
  w: TestWorkspace,
  agent: TestAgent,
  point: {
    session: string;
    run?: string | null;
    tokens?: number;
    cost?: string;
    at?: Date;
    temporality?: "delta" | "cumulative" | "event";
    /** When a cumulative total last rose; its window starts there too. */
    grewAt?: Date;
    user?: string | null;
  },
) => {
  const at = point.at ?? new Date();
  const grew = point.grewAt ?? at;
  const event = (point.temporality ?? "event") === "event";
  return insert("usage_points", {
    workspace_id: w.id,
    environment_id: w.environmentId,
    installation_id: agent.installationId,
    agent_id: agent.id,
    user_id: point.user === undefined ? w.owner.userId : point.user,
    session_ref: point.session,
    run_ref: point.run ?? null,
    host: "claude-code",
    signal: event ? "log" : "metric",
    source: event
      ? "claude_code.api_request"
      : point.cost
        ? "claude_code.cost.usage"
        : "claude_code.token.usage",
    model: "claude-sonnet-4-5",
    token_type: point.cost ? null : "input",
    tokens: point.cost ? null : (point.tokens ?? 100),
    cost_usd: point.cost ?? null,
    temporality: point.temporality ?? "event",
    window_start: grew,
    window_end: at,
    grew_at: grew,
    point_key: hex(32),
  });
};

/** A live session of the agent's in a run, its last tool call `quiet` minutes ago. */
async function liveSession(
  w: TestWorkspace,
  agent: TestAgent,
  run: { key: string; id?: string | null },
  quiet: number,
  session = hex(16),
) {
  const minutes = (n: number) => new Date(Date.now() - n * 60_000);
  await insert("active_sessions", {
    workspace_id: w.id,
    environment_id: w.environmentId,
    installation_id: agent.installationId,
    agent_id: agent.id,
    session_ref: session,
    run_ref: runRefOf(run.key),
    run_id: run.id ?? null,
    host: "claude-code",
    started_at: minutes(quiet + 1),
    last_seen_at: minutes(0),
    last_call_at: minutes(quiet),
    lease_expires_at: new Date(Date.now() + 5 * 60_000),
  });
  return session;
}

/** A path the run touched, by digest, in one repository. */
const touched = (
  w: TestWorkspace,
  run: { key: string; id?: string },
  path: string,
) =>
  insert("run_touches", {
    workspace_id: w.id,
    environment_id: w.environmentId,
    run_ref: runRefOf(run.key),
    run_id: run.id ?? null,
    path_digest: pathDigest(path),
    repository: pathDigest("remote:github.com/acme/app"),
  });

/** A publication in a run, decided by Cloud. */
const publication = (
  token: string,
  key: string,
  operation = "publish",
  n = 1,
) =>
  call(token, "actions:submit", (context) =>
    submitAction(context, randomUUID(), {
      tool: "outbox",
      operation,
      resource: { kind: "mcp_tool", id: "outbox" },
      params: { n },
      run: { key },
    }),
  );

/** A call the hook denied on its host, by a rule or a loop guard, named as its file declares it. */
const hostDenial = (
  token: string,
  key: string,
  rule: string,
  decidedAt = new Date(),
) =>
  withRuntime(token, "decisions:write", async (context) => {
    const caller = await runtimeCaller(context);
    const idempotency_key = `claude-code:${randomUUID()}`;
    return recordHostDecisions(context, {
      decisions: [
        {
          idempotency_key,
          admission_id: admissionId(caller, idempotency_key, null),
          tool: "outbox",
          operation: "publish",
          resource: { kind: "mcp_tool", id: "outbox" },
          params: { n: 9 },
          verdict: "deny",
          rule: { id: rule },
          reason: `Denied by ${rule}.`,
          decided_at: decidedAt.toISOString(),
          policy_digest: null,
          run: { key },
        },
      ],
    });
  });

const runIdOf = async (w: TestWorkspace, key: string) => {
  const [row]: { id: string }[] = await admin.query(
    `SELECT id FROM nodrail.runs WHERE workspace_id = $1 AND key = $2`,
    [w.id, key],
  );
  if (!row) throw new Error(`No run ${key}`);
  return row.id;
};

const dashboard = (w: TestWorkspace, person = w.owner) =>
  withWorkspace(person, w.id, (context) => getOverviewDashboard(context, ENV));

const overview = (w: TestWorkspace, runId: string, person = w.owner) =>
  withWorkspace(person, w.id, (context) => getRunOverview(context, ENV, runId));

/** A route's answer for a read-only personal token. */
async function read<Params extends object>(
  route: (
    request: NextRequest,
    segment: { params: Promise<Params> },
  ) => Promise<Response>,
  path: string,
  token: string,
  params: Params,
) {
  const response = await route(
    new NextRequest(`https://test.invalid/api/v1/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve(params) },
  );
  return { status: response.status, json: await response.json() };
}

async function guardedWorkspace(w?: TestWorkspace) {
  const workspace = w ?? (await createWorkspace());
  const bot = await createAgent(workspace, "bot");
  await publish(workspace, POLICY);
  return { w: workspace, bot, token: await issueToken(workspace, bot) };
}

describe("measured spend and idleness", () => {
  test("a session still spending tokens is not idle; a quiet one, a cumulative total and another workspace's usage don't count", async () => {
    const { w, bot } = await guardedWorkspace();
    const session = await liveSession(w, bot, { key: "feat/think" }, 10);
    const idle = async () =>
      (
        await withWorkspace(w.owner, w.id, (context) =>
          listActiveRuns(context, ENV),
        )
      ).runs[0]!.activity.idle;
    expect(await idle()).toBe(true);

    // Tokens measured before the last call say nothing about since.
    await measured(w, bot, { session, at: new Date(Date.now() - 20 * 60_000) });
    expect(await idle()).toBe(true);
    // A cumulative total re-exported now that last rose before the call
    // says nothing about since.
    await measured(w, bot, {
      session,
      temporality: "cumulative",
      grewAt: new Date(Date.now() - 20 * 60_000),
    });
    expect(await idle()).toBe(true);
    // The same session ref in another workspace is that workspace's.
    const other = await guardedWorkspace();
    await measured(other.w, other.bot, { session });
    expect(await idle()).toBe(true);

    await measured(w, bot, { session });
    expect(await idle()).toBe(false);
    // The sweep asks the same question, so it flags nothing either.
    await asMaintenance((manager) => flagIdleSessions(manager));
    const [row]: { flagged: boolean }[] = await admin.query(
      `SELECT idle_flagged_at IS NOT NULL AS flagged
       FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    expect(row!.flagged).toBe(false);
  });
});

describe("measured spend from counters", () => {
  test("a new delta counter is spending; with events from the session, only its events count", async () => {
    const { w, bot } = await guardedWorkspace();
    const session = await liveSession(w, bot, { key: "feat/count" }, 10);
    const idle = async () => (await dashboard(w)).activeRuns.idle === 1;
    expect(await idle()).toBe(true);
    await measured(w, bot, { session, temporality: "delta" });
    expect(await idle()).toBe(false);
    // Once the session sent an event, its counters are left out, and an
    // old event says nothing about now.
    await measured(w, bot, {
      session,
      at: new Date(Date.now() - 20 * 60_000),
    });
    expect(await idle()).toBe(true);
  });
});

/** A body with every point's end at `end`, its start (the series) kept. */
const endingAt = (body: Body, end: Date): Body =>
  JSON.parse(JSON.stringify(body), (key, value: unknown) =>
    key === "timeUnixNano" ? String(BigInt(end.getTime()) * 1_000_000n) : value,
  ) as Body;

describe("measured spend from cumulative counters only", () => {
  test("a session exporting cumulative totals is spending while they rise, and idle once it only re-sends them", async () => {
    const { w, bot, token } = await guardedWorkspace();
    // Claude Code's fixtures name this session; it last called a tool 10
    // minutes ago and has sent no event, so only its counters count.
    await liveSession(
      w,
      bot,
      { key: "feat/cumulative" },
      10,
      sessionRef(CLAUDE_SESSION),
    );
    const idle = async () => (await dashboard(w)).activeRuns.idle === 1;
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    // Its series started 20 minutes ago; the first total came before the call.
    const now = Date.now();
    const first = fixture(
      "claude-code-metrics-cumulative-1.json",
      20 * 60_000,
      now,
    );
    expect((await sendMetrics(token, first)).status).toBe(200);
    expect(await idle()).toBe(true);
    // The same totals re-exported now: nothing was spent since.
    expect(
      (await sendMetrics(token, endingAt(first, minutesAgo(1)))).status,
    ).toBe(200);
    expect(await idle()).toBe(true);
    // Its totals rose: it is still working without calling a tool.
    const second = fixture(
      "claude-code-metrics-cumulative-2.json",
      20 * 60_000,
      now,
    );
    expect(
      (await sendMetrics(token, endingAt(second, new Date()))).status,
    ).toBe(200);
    expect(await idle()).toBe(false);
  });
});

describe("the overview dashboard", () => {
  test("adds up spend today, cost per surviving PR, active, stuck and stopped runs and conflicts", async () => {
    const { w } = await trusted();
    const { bot, token } = await guardedWorkspace(w);

    // Spend: today's points count, yesterday's don't.
    const spender = hex(16);
    await measured(w, bot, { session: spender, cost: "1.25" });
    await measured(w, bot, { session: spender, tokens: 300 });
    await measured(w, bot, {
      session: spender,
      cost: "9",
      at: new Date(Date.now() - 2 * DAY),
    });

    // PRs: one survived, one reverted, with their branches' usage.
    await submitOutcomes(w, [
      pr(1, { head_branch: "feat-kept" }),
      pr(2, {
        head_branch: "feat-gone",
        reverted: true,
        reverted_at: ago(DAY),
      }),
    ]);
    for (const [branch, cost] of [
      ["feat-kept", "4"],
      ["feat-gone", "6"],
    ] as const)
      await measured(w, bot, {
        session: hex(16),
        run: runRefOf(`github.com/acme/ci/${branch}`),
        cost,
        at: new Date(Date.now() - 11 * DAY),
      });

    // Live: one idle run and one working run that touched the same path.
    await publication(token, "feat/idle");
    const idleId = await runIdOf(w, "feat/idle");
    await liveSession(w, bot, { key: "feat/idle", id: idleId }, 10);
    await liveSession(w, bot, { key: "feat/busy" }, 0);
    await touched(w, { key: "feat/idle", id: idleId }, "src/app.ts");
    await touched(w, { key: "feat/busy" }, "src/app.ts");

    // A loop guard denied a call in a run, and a person stopped another.
    for (let n = 0; n < 3; n += 1) await publication(token, "feat/loop");
    const loopId = await runIdOf(w, "feat/loop");
    await publication(token, "feat/stop");
    const stopId = await runIdOf(w, "feat/stop");
    await withWorkspace(w.owner, w.id, (context) =>
      stopRun(context, ENV, stopId, { reason: "Wrong branch" }),
    );

    const answer = await dashboard(w);
    expect(answer.spendToday).toEqual({
      since: expect.stringMatching(/T00:00:00\.000Z$/),
      costUsd: "1.25",
      estimatedCostUsd: null,
      unpricedTokens: 0,
      tokens: { input: 300, output: 0, cacheRead: 0, cacheCreation: 0 },
      measuredThrough: expect.any(String),
    });
    const totals = (
      await withWorkspace(w.owner, w.id, (context) =>
        outcomeInsights(context, ENV, "30d", "model"),
      )
    ).totals;
    expect(answer.costPerSurvivingPr).toEqual({
      range: "30d",
      costUsd: totals.costPerSurvivingUsd,
      merged: 2,
      surviving: 1,
    });
    // Both PRs' cost over the one that survived.
    expect(answer.costPerSurvivingPr.costUsd).toBe("10");
    expect(answer.activeRuns).toEqual({ total: 2, idle: 1 });
    expect(answer.stuckRuns.total).toBe(2);
    expect(answer.stuckRuns.runs).toEqual(
      expect.arrayContaining([
        {
          run: "feat/loop",
          runId: loopId,
          reasons: ["guard"],
          guard: "no-repeats",
          since: expect.any(String),
        },
        {
          run: "feat/idle",
          runId: idleId,
          reasons: ["idle"],
          guard: null,
          since: expect.any(String),
        },
      ]),
    );
    expect(answer.stoppedRuns).toEqual({
      total: 1,
      runs: [
        {
          run: "feat/stop",
          runId: stopId,
          stop: {
            at: expect.any(String),
            by: { kind: "person", name: "Owner" },
            reason: "Wrong branch",
          },
        },
      ],
    });
    expect(answer.conflicts).toEqual([
      {
        runs: expect.arrayContaining(["feat/idle", runRefOf("feat/busy")]),
        paths: 1,
      },
    ]);

    // The API answers the same, in snake_case.
    const api = await read(
      dashboardRoute,
      "overview/dashboard",
      await readerToken(w),
      {},
    );
    expect(api.status).toBe(200);
    expect(api.json).toEqual(toWire(await dashboard(w)));

    // A viewer sees only their own spend, and another workspace nothing.
    const viewer = await addMember(w, "viewer");
    expect((await dashboard(w, viewer)).spendToday.costUsd).toBeNull();
    const other = await guardedWorkspace();
    expect(await dashboard(other.w)).toMatchObject({
      spendToday: { costUsd: null },
      costPerSurvivingPr: { costUsd: null, merged: 0 },
      activeRuns: { total: 0, idle: 0 },
      stuckRuns: { total: 0, runs: [] },
      stoppedRuns: { total: 0, runs: [] },
      conflicts: [],
    });
  });

  test("spend today counts a point whole on the day its window ends, as Insights does", async () => {
    const { w, bot } = await guardedWorkspace();
    const { since } = (await dashboard(w)).spendToday;
    // A delta counter whose window began before midnight and ended after.
    const end = new Date();
    await insert("usage_points", {
      workspace_id: w.id,
      environment_id: w.environmentId,
      installation_id: bot.installationId,
      agent_id: bot.id,
      user_id: w.owner.userId,
      session_ref: hex(16),
      host: "claude-code",
      signal: "metric",
      source: "claude_code.cost.usage",
      model: "claude-sonnet-4-5",
      cost_usd: "2",
      temporality: "delta",
      window_start: new Date(Date.parse(since) - 60_000),
      window_end: end,
      grew_at: end,
      point_key: hex(32),
    });
    const insights = await withWorkspace(w.owner, w.id, (context) =>
      spendBreakdown(context, ENV, "24h", "model"),
    );
    expect((await dashboard(w)).spendToday.costUsd).toBe("2");
    expect(insights.rows.map((row) => row.costUsd)).toEqual(["2"]);
  });

  test("a run the host's loop guard denied, and that is idle too, is listed once with both reasons", async () => {
    const { w, bot, token } = await guardedWorkspace();
    await publication(token, "feat/both");
    const runId = await runIdOf(w, "feat/both");
    await liveSession(w, bot, { key: "feat/both", id: runId }, 10);
    await hostDenial(token, "feat/both", "no-repeats");
    // A host's denial by a rule, not a guard, makes nothing stuck.
    await hostDenial(token, "feat/fine", "publish");
    const { stuckRuns } = await dashboard(w);
    expect(stuckRuns).toEqual({
      total: 1,
      runs: [
        {
          run: "feat/both",
          runId,
          reasons: ["idle", "guard"],
          guard: "no-repeats",
          since: expect.any(String),
        },
      ],
    });
  });

  test("a guard's denial over an hour old no longer makes a run stuck", async () => {
    const { w, token } = await guardedWorkspace();
    for (let n = 0; n < 3; n += 1) await publication(token, "feat/old");
    await admin.query(
      `UPDATE nodrail.action_requests SET created_at = created_at - interval '2 hours',
              expires_at = expires_at - interval '2 hours',
              last_attempt_at = last_attempt_at - interval '2 hours'
       WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.audit_events SET occurred_at = occurred_at - interval '2 hours'
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect((await dashboard(w)).stuckRuns.total).toBe(0);
  });

  test("a host's guard denial reported late counts by when the hook denied, not when it arrived", async () => {
    const { w, token } = await guardedWorkspace();
    await publication(token, "feat/late");
    // Denied on the host two hours ago, the report buffered until now.
    await hostDenial(
      token,
      "feat/late",
      "no-repeats",
      new Date(Date.now() - 2 * 60 * 60_000),
    );
    expect((await dashboard(w)).stuckRuns).toEqual({ total: 0, runs: [] });
    // Its page still shows the denial, at the time the hook made it.
    const runId = await runIdOf(w, "feat/late");
    const [guard] = (await overview(w, runId)).guards;
    expect(guard).toMatchObject({ id: "no-repeats", kind: "denied" });
    expect(Date.parse(guard!.at)).toBeLessThan(Date.now() - 60 * 60_000);
    // One denied 5 minutes ago, reported as late, makes the run stuck.
    await hostDenial(
      token,
      "feat/late",
      "no-repeats",
      new Date(Date.now() - 5 * 60_000),
    );
    const { stuckRuns } = await dashboard(w);
    expect(stuckRuns.total).toBe(1);
    expect(Date.parse(stuckRuns.runs[0]!.since!)).toBeLessThan(
      Date.now() - 4 * 60_000,
    );
  });

  test("counts every active, idle and stuck run, past the active list's cap", async () => {
    const { w, bot } = await guardedWorkspace();
    // 203 idle runs and 2 working ones: more than listActiveRuns returns.
    await admin.query(
      `INSERT INTO nodrail.active_sessions
         (workspace_id, environment_id, installation_id, agent_id, session_ref,
          run_ref, host, started_at, last_seen_at, last_call_at, lease_expires_at)
       SELECT $1, $2, $3, $4, substr(md5('s' || n), 1, 32),
              substr(md5('r' || n), 1, 32), 'claude-code',
              clock_timestamp() - interval '11 minutes', clock_timestamp(),
              clock_timestamp() - interval '10 minutes',
              clock_timestamp() + interval '5 minutes'
       FROM generate_series(1, 203) n`,
      [w.id, w.environmentId, bot.installationId, bot.id],
    );
    await liveSession(w, bot, { key: "feat/one" }, 0);
    await liveSession(w, bot, { key: "feat/two" }, 0);
    const listed = await withWorkspace(w.owner, w.id, (context) =>
      listActiveRuns(context, ENV),
    );
    expect(listed.runs.length).toBeLessThan(205);
    const answer = await dashboard(w);
    expect(answer.activeRuns).toEqual({ total: 205, idle: 203 });
    expect(answer.stuckRuns.total).toBe(203);
    expect(answer.stuckRuns.runs).toHaveLength(DASHBOARD_LIST_LIMIT);
  });
});

describe("a run's page", () => {
  test("unifies its usage, budgets, loop guards, stop, live sessions and overlaps", async () => {
    const { w, bot, token } = await guardedWorkspace();
    const key = "feat/page";
    // Two identical publications pass, the third is denied by no-repeats;
    // a host denial by the same guard; then stop-repeats stops the run.
    for (let n = 0; n < 3; n += 1) await publication(token, key);
    await hostDenial(token, key, "no-repeats");
    for (let n = 0; n < 3; n += 1) await publication(token, key, "retry", 2);
    const runId = await runIdOf(w, key);
    const session = await liveSession(w, bot, { key, id: runId }, 0);
    await measured(w, bot, { session, run: runRefOf(key), cost: "1.5" });
    await touched(w, { key, id: runId }, "src/a.ts");
    await touched(w, { key, id: runId }, "src/b.ts");
    // Touches are shown to readers for runs with a session, as Live does.
    await liveSession(w, bot, { key: "feat/other" }, 0);
    await liveSession(w, bot, { key: "feat/third" }, 0);
    await touched(w, { key: "feat/other" }, "src/a.ts");
    await touched(w, { key: "feat/other" }, "src/b.ts");
    await touched(w, { key: "feat/third" }, "src/b.ts");

    const page = await overview(w, runId);
    const summary = await withWorkspace(w.owner, w.id, (context) =>
      getRun(context, ENV, runId),
    );
    const { timeline: _timeline, unanswered: _unanswered, ...fields } = summary;
    expect(page).toMatchObject(fields);
    expect(page.usage?.costUsd).toBe("1.5");
    expect(page.stop).toMatchObject({
      by: { kind: "guard", guard: "stop-repeats" },
    });
    expect(page.active).toMatchObject({ sessions: 1, idle: false });
    expect(page.budgets).toEqual([
      expect.objectContaining({
        id: "run-spend",
        unit: "usd_cents",
        used: 150,
        limit: 200,
        state: "ok",
        window: { per: "run", across: "run", endsAt: null },
      }),
    ]);
    expect(page.guards.map(({ id, kind }) => `${kind} ${id}`).sort()).toEqual([
      "denied no-repeats",
      "denied no-repeats",
      "denied stop-repeats",
      "stopped stop-repeats",
    ]);
    expect(page.overlaps).toEqual([
      { runs: [key, runRefOf("feat/other")], paths: 2 },
      { runs: [key, runRefOf("feat/third")], paths: 1 },
    ]);

    // The API answers the same, in snake_case; a run elsewhere is not found.
    const reader = await readerToken(w);
    const api = await read(runOverviewRoute, `runs/${runId}/overview`, reader, {
      id: runId,
    });
    expect(api.status).toBe(200);
    expect(api.json).toEqual(toWire(await overview(w, runId)));
    const other = await guardedWorkspace();
    const missing = await read(
      runOverviewRoute,
      `runs/${runId}/overview`,
      await readerToken(other.w),
      { id: runId },
    );
    expect(missing.status).toBe(404);

    // A viewer sees the run but not the budgets, which add up everyone's usage.
    const viewer = await addMember(w, "viewer");
    const seen = await overview(w, runId, viewer);
    expect(seen.budgets).toEqual([]);
  });

  test("a run with nothing measured or touched reads empty, its budget at zero", async () => {
    const { w, token } = await guardedWorkspace();
    await publication(token, "feat/quiet");
    const runId = await runIdOf(w, "feat/quiet");
    const page = await overview(w, runId);
    expect(page).toMatchObject({
      usage: null,
      stop: null,
      active: null,
      outcome: null,
      guards: [],
      overlaps: [],
      budgets: [expect.objectContaining({ id: "run-spend", used: 0 })],
    });
  });
});

describe("migration", () => {
  test(
    "lets the sweep read a session's token counts, never its cost or model, and takes that back",
    () =>
      withMigrationScratch(
        `${backendTestDatabase().database}_idle_spend`,
        [IdleSpend9999996000000],
        async ({ owner, seed, ownerUrl }) => {
          const reads = async () => {
            const can = (column: string) =>
              `has_column_privilege('nodrail_maintenance', 'nodrail.usage_points', '${column}', 'SELECT') AS ${column}`;
            const [row] = await seed.query(
              `SELECT ${["tokens", "session_ref", "window_end", "cost_usd", "model", "user_id"].map(can).join(", ")}`,
            );
            return row;
          };
          const granted = {
            tokens: true,
            session_ref: true,
            window_end: true,
            cost_usd: false,
            model: false,
            user_id: false,
          };
          expect(await reads()).toEqual(granted);
          revertMigrationsThrough(ownerUrl, "IdleSpend");
          // Retention's own columns stay.
          expect(await reads()).toEqual({
            ...granted,
            tokens: false,
            session_ref: false,
          });
          await owner.runMigrations();
          expect(await reads()).toEqual(granted);
        },
      ),
    120_000,
  );
  test(
    "records when each kept point last grew, its window's end for those kept before, without holding the table, and takes it back",
    () =>
      withMigrationScratch(
        `${backendTestDatabase().database}_grew_at`,
        [UsageGrewAt9999996100000],
        async ({ owner, seed, ownerUrl }) => {
          const column = async () =>
            (
              await seed.query(
                `SELECT is_nullable FROM information_schema.columns
                 WHERE table_schema = 'nodrail' AND table_name = 'usage_points'
                   AND column_name = 'grew_at'`,
              )
            ).map((row: { is_nullable: string }) => row.is_nullable);
          expect(await column()).toEqual(["NO"]);
          revertMigrationsThrough(ownerUrl, "UsageGrewAt");
          expect(await column()).toEqual([]);
          // Cumulative totals kept before, more than one batch of them: no
          // workspace needed for this.
          const kept = 2500;
          await seed.query("SET session_replication_role = replica");
          await seed.query(
            `INSERT INTO nodrail.usage_points
               (workspace_id, environment_id, session_ref, host, signal, source,
                token_type, tokens, temporality, window_start, window_end, point_key)
             SELECT $1, $2, md5(i::text), 'claude-code', 'metric',
                    'claude_code.token.usage', 'input', 10, 'cumulative',
                    '2026-11-01T10:00:00Z',
                    '2026-11-01T10:05:00Z'::timestamptz + i * interval '1 second',
                    encode(sha256(convert_to(i::text, 'UTF8')), 'hex')
             FROM generate_series(1, $3::int) i`,
            [randomUUID(), randomUUID(), kept],
          );
          await seed.query("SET session_replication_role = origin");

          // Run as the migration runner runs it, noting which locks on the
          // table each backfill batch and each validation holds: the reads
          // ingest, budgets and the access check make must get through.
          const runner = owner.createQueryRunner();
          const migration = new UsageGrewAt9999996100000();
          const held: { sql: string; modes: string[] }[] = [];
          const query = runner.query.bind(runner);
          runner.query = (async (sql: string, ...rest: unknown[]) => {
            const result = await (query as (...args: unknown[]) => unknown)(
              sql,
              ...rest,
            );
            if (/^\s*(UPDATE|ALTER TABLE \S+ VALIDATE)/.test(sql))
              held.push({
                sql: sql.trim().split(/\s+/).slice(0, 4).join(" "),
                modes: (
                  await query(
                    `SELECT mode FROM pg_locks
                     WHERE pid = pg_backend_pid()
                       AND relation = 'nodrail.usage_points'::regclass`,
                  )
                ).map((row: { mode: string }) => row.mode),
              });
            return result;
          }) as typeof runner.query;
          try {
            if (migration.transaction !== false)
              await runner.startTransaction();
            await migration.up(runner);
            if (runner.isTransactionActive) await runner.commitTransaction();
            // Down by hand too, so the runner can record it going up.
            await migration.down(runner);
          } finally {
            await runner.release();
          }
          const letThrough = [
            "AccessShareLock",
            "RowShareLock",
            "RowExclusiveLock",
            "ShareUpdateExclusiveLock",
          ];
          for (const each of held)
            expect(
              each.modes.filter((mode) => !letThrough.includes(mode)),
              each.sql,
            ).toEqual([]);
          // A thousand rows per transaction, and both checks validated alone.
          const batches = held.filter((each) => each.sql.startsWith("UPDATE"));
          expect(batches.length).toBeGreaterThanOrEqual(Math.ceil(kept / 1000));
          expect(
            held.filter((each) => each.sql.includes("VALIDATE")),
          ).toHaveLength(2);

          await owner.runMigrations();
          expect(await column()).toEqual(["NO"]);
          const [row] = await seed.query(
            `SELECT count(*) FILTER (WHERE grew_at = window_end)::int AS backfilled,
                    has_column_privilege('nodrail_maintenance', 'nodrail.usage_points', 'grew_at', 'SELECT') AS granted,
                    (SELECT convalidated FROM pg_constraint
                     WHERE conname = 'usage_points_grew') AS validated,
                    (SELECT count(*)::int FROM pg_constraint
                     WHERE conname = 'grew_at_filled') AS leftover
             FROM nodrail.usage_points`,
          );
          expect(row).toEqual({
            backfilled: kept,
            granted: true,
            validated: true,
            leftover: 0,
          });
          // A writer that does not say when a point grew (one deployed
          // before this) has it at the window's end; made to fire here too,
          // where the seed skips foreign keys.
          await seed.query(
            "ALTER TABLE nodrail.usage_points ENABLE ALWAYS TRIGGER usage_points_grew_at",
          );
          await seed.query("SET session_replication_role = replica");
          const [unnamed] = await seed.query(
            `INSERT INTO nodrail.usage_points
               (workspace_id, environment_id, session_ref, host, signal, source,
                token_type, tokens, temporality, window_start, window_end, point_key)
             VALUES ($1, $2, $3, 'claude-code', 'metric', 'claude_code.token.usage',
                     'input', 10, 'cumulative', '2026-11-02T10:00:00Z',
                     '2026-11-02T10:05:00Z', $4)
             RETURNING grew_at = window_end AS filled`,
            [randomUUID(), randomUUID(), hex(16), hex(32)],
          );
          expect(unnamed).toEqual({ filled: true });
          await seed.query("SET session_replication_role = origin");
          // A time outside its window is refused.
          await expect(
            seed.query(
              `UPDATE nodrail.usage_points SET grew_at = window_end + interval '1 second'`,
            ),
          ).rejects.toThrow(/usage_points_grew/);
          revertMigrationsThrough(ownerUrl, "UsageGrewAt");
          expect(await column()).toEqual([]);
          expect(
            await seed.query(
              "SELECT 1 FROM pg_proc WHERE proname = 'usage_points_grew_at'",
            ),
          ).toEqual([]);
        },
      ),
    120_000,
  );
});
