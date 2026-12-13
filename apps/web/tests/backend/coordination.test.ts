import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GET as accessRoute } from "@/app/api/v1/runtime/access/route";
import { POST as touchesRoute } from "@/app/api/v1/runtime/touches/route";
import { POST as releaseRoute } from "@/app/api/v1/runtime/touches/release/route";
import { GET as activeRoute } from "@/app/api/v1/runs/active/route";
import {
  GET as environmentRoute,
  PATCH as environmentPatch,
} from "@/app/api/v1/environments/[slug]/route";
import { readWorkspace, withWorkspace } from "@/server/db/context";
import { withRuntime } from "@/server/db/runtime-context";
import { pauseAgent } from "@/server/modules/agents";
import { createApiToken } from "@/server/modules/api-tokens";
import {
  environmentSettings,
  admitRun,
  listActiveRuns,
  updateEnvironmentSettings,
} from "@/server/modules/coordination";
import { getRunSummary, listRuns } from "@/server/modules/runs";
import { publishIntendedRevision } from "@/server/modules/inventory";
import { publishPlanned } from "@/server/modules/policies/publish";
import { plan } from "@/server/modules/policies/rule-files";
import {
  flagIdleSessions,
  sweepCoordination,
} from "@/server/maintenance/coordination";
import { asMaintenance } from "@/server/db/context";
import {
  ACTIVE_LEASE_SECONDS,
  DISPATCH_LEASE_SECONDS,
  IDLE_AFTER_DEFAULT_SECONDS,
  IDLE_AFTER_MAX_SECONDS,
} from "@/contracts/v1/coordination";
import { runMigrations } from "../../scripts/local-stack.mjs";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withScratchDatabase,
} from "../support/local-stack";
import { getJson, postJson } from "./reporting-world";
import { ENV, dispatch, publish } from "./runs-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
  type TestWorkspace,
} from "./world";

useDatabase();

const getPrincipal = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/current", () => ({ getPrincipal }));

const origin = "https://control.example.test";
beforeEach(() => vi.stubEnv("APP_ORIGIN", origin));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const POLICY = (max = 1) => `- required_engine_version: 6
- rule: Anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- run_limit: Runs at a time
  id: runs
  max_active_runs: ${max}
  across: environment
- path_lock: Migrations
  id: migrations
  exclusive_paths: ["db/migrations/**"]
`;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ref = (text: string) => sha(text).slice(0, 32);
const session = () => ref(randomUUID());

type Access = {
  status: number;
  json: {
    run_limit?: { id: string; max: number; active: number; across: string };
    run_limit_warning?: { id: string };
    paused: boolean;
  };
};

async function access(
  token: string,
  place: { run: string; session: string; event?: string },
  extra: Record<string, string> = {},
): Promise<Access> {
  const query = new URLSearchParams({
    call: `codex:${randomUUID()}`,
    ...place,
    ...extra,
  });
  const response = await accessRoute(
    new NextRequest(`${origin}/api/v1/runtime/access?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, json: await response.json() };
}

/** Two repositories, as the hook names them: by digest only. */
const REPO = sha("remote:github.com/acme/app");
const OTHER_REPO = sha("remote:github.com/acme/site");

const touches = (token: string, body: object) =>
  postJson(touchesRoute, "runtime/touches", token, {
    repository: REPO,
    ...body,
  });

/** The migrations lock, as a change of `place` to `paths` asks for it. */
const askLock = async (
  token: string,
  place: { run: string; session: string },
  paths: string[] = [],
) =>
  (await touches(token, { ...place, paths, locks: ["migrations"] })).json
    .locks[0];

const release = (token: string, body: object) =>
  postJson(releaseRoute, "runtime/touches/release", token, {
    repository: REPO,
    ...body,
  });

/**
 * Time passing for a workspace's sessions: every time they keep moves
 * back together, so a lease that was live stays as live as it was.
 */
const elapse = (w: TestWorkspace, minutes: number) =>
  admin.query(
    `UPDATE nodrail.active_sessions SET
       started_at = started_at - make_interval(secs => $2::float8 * 60),
       last_seen_at = last_seen_at - make_interval(secs => $2::float8 * 60),
       last_call_at = last_call_at - make_interval(secs => $2::float8 * 60),
       lease_expires_at = lease_expires_at - make_interval(secs => $2::float8 * 60)
     WHERE workspace_id = $1`,
    [w.id, minutes],
  );

async function coordinated(max = 1) {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const other = await createAgent(w, "other");
  await publish(w, POLICY(max));
  return {
    w,
    token: await issueToken(w, bot),
    second: await issueToken(w, other),
  };
}

/** A workspace with the default policy, and one run of its agent's. */
async function idleRun() {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  await publish(w);
  const token = await issueToken(w, bot);
  return { w, token, one: { run: "feat/idle", session: session() } };
}

/** An API token that may read the workspace's runs. */
const readerToken = async (w: TestWorkspace) =>
  (
    await withWorkspace(w.owner, w.id, (context) =>
      createApiToken(context, {
        name: "Reader",
        scopes: ["read"],
        expiresInDays: 30,
      }),
    )
  ).secret;

const active = (w: TestWorkspace, query: object = {}) =>
  withWorkspace(w.owner, w.id, (context) =>
    listActiveRuns(context, ENV, query),
  );

/** Whether the workspace's one session has its idle flag recorded. */
const idleFlagged = async (w: TestWorkspace) =>
  (
    await admin.query(
      `SELECT idle_flagged_at IS NOT NULL AS flagged
       FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    )
  )[0].flagged;

describe("the active-session registry", () => {
  test("heartbeats keep a session active, a tool call is its last call, SessionEnd ends it", async () => {
    const { w, token } = await coordinated(5);
    const one = { run: "acme/app/feat-a", session: session() };
    expect(
      (await access(token, { ...one, event: "SessionStart" })).json,
    ).toMatchObject({ paused: false, run_limit: null });
    let runs = (await active(w)).runs;
    expect(runs).toEqual([
      expect.objectContaining({
        run: ref(one.run),
        runId: null,
        overlaps: 0,
        activity: expect.objectContaining({
          sessions: 1,
          lastCallAt: null,
          idle: false,
        }),
      }),
    ]);
    await access(token, { ...one, event: "PreToolUse" });
    runs = (await active(w)).runs;
    expect(runs[0]!.activity.lastCallAt).not.toBeNull();
    const [row] = await admin.query(
      `SELECT host, user_id, project_id, session_ref, run_ref, lease_expires_at - last_seen_at AS lease
       FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    // Only digests: the run key and the session id are never stored.
    expect(row).toMatchObject({
      host: "codex",
      session_ref: one.session,
      run_ref: ref(one.run),
    });
    expect(JSON.stringify(row)).not.toContain("feat-a");

    await access(token, { ...one, event: "SessionEnd" });
    expect((await active(w)).runs).toEqual([]);
  });

  test("a check without a run or a session records nothing and answers as before", async () => {
    const w = await createWorkspace();
    const bot = await createAgent(w, "bot");
    await publish(w);
    const token = await issueToken(w, bot);
    const response = await access(token, { run: "x", session: "" }, {});
    expect(response.status).toBe(422);
    const plain = await accessRoute(
      new NextRequest(`${origin}/api/v1/runtime/access`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect(plain.status).toBe(200);
    expect(await plain.json()).not.toHaveProperty("run_limit");
    expect((await active(w)).runs).toEqual([]);
  });

  test("with run limits, a check that names no run is refused: it can't be counted", async () => {
    const { w, token } = await coordinated();
    const plain = await accessRoute(
      new NextRequest(`${origin}/api/v1/runtime/access?call=codex:x`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect(plain.status).toBe(422);
    expect((await plain.json()).error.message).toContain(
      "must name its run and session",
    );
    expect((await active(w)).runs).toEqual([]);
  });

  test("a connected run is named by its key, and run summaries carry its activity", async () => {
    const { w, token } = await coordinated(5);
    await dispatch(token, "qa", { key: "feat/live" });
    const live = { run: "feat/live", session: session() };
    await access(token, { ...live, event: "PreToolUse" });
    const [listed] = (await active(w)).runs;
    expect(listed).toMatchObject({
      run: "feat/live",
      runId: expect.any(String),
    });
    const summary = await withWorkspace(w.owner, w.id, (context) =>
      getRunSummary(context, ENV, listed!.runId!),
    );
    expect(summary.active).toMatchObject({ sessions: 1, idle: false });
    const { runs } = await withWorkspace(w.owner, w.id, (context) =>
      listRuns(context, ENV),
    );
    expect(runs[0]!.active?.sessions).toBe(1);
    await access(token, { ...live, event: "SessionEnd" });
    const ended = await withWorkspace(w.owner, w.id, (context) =>
      getRunSummary(context, ENV, listed!.runId!),
    );
    expect(ended.active).toBeNull();
  });

  test("a session gone quiet after its turn reads idle before its lease runs out, with no sweep", async () => {
    const { w, token } = await coordinated(5);
    await dispatch(token, "qa", { key: "feat/quiet" });
    const one = { run: "feat/quiet", session: session() };
    const listed = async () => (await active(w)).runs[0]?.activity;
    const summarized = async (runId: string) =>
      (
        await withWorkspace(w.owner, w.id, (context) =>
          getRunSummary(context, ENV, runId),
        )
      ).active;
    // What Claude Code sends when its person walks away: the turn's last
    // tool call, its stop, one notice a minute later, then nothing at all.
    await access(token, { ...one, event: "PreToolUse" });
    await access(token, { ...one, event: "Stop" });
    await elapse(w, 1);
    await access(token, { ...one, event: "Notification" });
    const runId = (await active(w)).runs[0]!.runId!;
    await elapse(w, 3);
    expect(await listed()).toMatchObject({ idle: false });
    expect(await summarized(runId)).toMatchObject({ idle: false });
    // Past the default threshold (5 minutes), and still inside the lease.
    await elapse(w, 2);
    expect(await listed()).toMatchObject({ sessions: 1, idle: true });
    expect(await summarized(runId)).toMatchObject({ sessions: 1, idle: true });
    // Nothing had to write it down for reads to see it.
    expect(await idleFlagged(w)).toBe(false);
    // The sweep records what reads already show.
    await asMaintenance((manager) => flagIdleSessions(manager));
    expect(await idleFlagged(w)).toBe(true);
    // Its lease runs out ten minutes after the notice: no longer active.
    await elapse(w, 5);
    expect((await active(w)).runs).toEqual([]);
    expect(await summarized(runId)).toBeNull();
    // Back with a tool call: active, not idle, the flag cleared.
    await access(token, { ...one, event: "PreToolUse" });
    expect(await listed()).toMatchObject({ sessions: 1, idle: false });
    expect(await idleFlagged(w)).toBe(false);
  });

  test("every threshold allowed shows a quiet session idle before its lease runs out", async () => {
    expect(IDLE_AFTER_DEFAULT_SECONDS).toBeLessThan(ACTIVE_LEASE_SECONDS);
    expect(IDLE_AFTER_MAX_SECONDS).toBeLessThan(ACTIVE_LEASE_SECONDS);
    const { w, token, one } = await idleRun();
    const threshold = (idleAfterSeconds: number) =>
      withWorkspace(w.owner, w.id, (context) =>
        updateEnvironmentSettings(context, ENV, { idleAfterSeconds }),
      );
    const idle = async () => (await active(w)).runs[0]?.activity.idle;
    await threshold(IDLE_AFTER_MAX_SECONDS);
    // The last beat is the tool call itself: the lease runs from it.
    await access(token, { ...one, event: "PreToolUse" });
    await elapse(w, IDLE_AFTER_MAX_SECONDS / 60 - 0.5);
    expect(await idle()).toBe(false);
    // Half a minute past the highest threshold, half a minute of lease left.
    await elapse(w, 1);
    expect(await idle()).toBe(true);
    // A threshold is read when the session is: a higher one shows it
    // working again at once, a lower one idle at once.
    await elapse(w, -2);
    expect(await idle()).toBe(false);
    await threshold(IDLE_AFTER_MAX_SECONDS / 2);
    expect(await idle()).toBe(true);
  });

  test("a session that keeps talking without a tool call reads idle, and its own beats record it", async () => {
    const { w, token, one } = await idleRun();
    const idle = async () => (await active(w)).runs[0]?.activity.idle;
    await access(token, { ...one, event: "SessionStart" });
    // A prompt, a stop, a notice every two minutes, no tool call: the
    // session stays active, and past 5 minutes it is idle.
    const beats = ["UserPromptSubmit", "Stop", "Notification", "Stop"];
    const seen: (boolean | undefined)[] = [];
    for (const event of beats) {
      await elapse(w, 2);
      await access(token, { ...one, event });
      seen.push(await idle());
    }
    expect(seen).toEqual([false, false, true, true]);
    const [row] = await admin.query(
      `SELECT idle_flagged_at IS NOT NULL AS flagged,
              lease_expires_at > clock_timestamp() AS live
       FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    expect(row).toEqual({ flagged: true, live: true });
    await access(token, { ...one, event: "PreToolUse" });
    expect(await idle()).toBe(false);
  });

  test("the spend hook keeps a session that still spends from being flagged", async () => {
    const { w, token, one } = await idleRun();
    await withWorkspace(w.owner, w.id, (context) =>
      updateEnvironmentSettings(context, ENV, { idleAfterSeconds: 60 }),
    );
    await access(token, { ...one, event: "PreToolUse" });
    await elapse(w, 2);
    // The hook is SQL over the session row and the time since which it
    // has been quiet, so reads can ask it inside their own statements.
    const spending = vi.fn(
      (row: string, since: string) =>
        `${row}.session_ref = '${one.session}' AND ${since} < clock_timestamp()`,
    );
    // The sweep covers every workspace: only this session is looked at.
    await asMaintenance((manager) => flagIdleSessions(manager, spending));
    expect(spending).toHaveBeenCalledWith("s", expect.any(String));
    expect(await idleFlagged(w)).toBe(false);
    // By default, measured usage decides, and this session measured none.
    await asMaintenance((manager) => flagIdleSessions(manager));
    expect(await idleFlagged(w)).toBe(true);
    expect((await active(w)).runs[0]!.activity.idle).toBe(true);
  });
});

describe("max_active_runs", () => {
  test("a full run limit refuses a new run with a reason, and a finished run frees its slot", async () => {
    const { w, token, second } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    expect(
      (await access(token, { ...a, event: "SessionStart" })).json,
    ).toMatchObject({
      run_limit: null,
    });
    // A second session of the same run shares its slot.
    expect(
      (
        await access(second, {
          run: a.run,
          session: session(),
          event: "PreToolUse",
        })
      ).json.run_limit,
    ).toBeNull();
    // Named with the oldest run that fills it, as before plus its holder.
    expect(
      (await access(second, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toEqual({
      id: "runs",
      max: 1,
      active: 1,
      across: "environment",
      holder: {
        run: ref(a.run),
        idle_seconds: expect.any(Number),
        expires_in_seconds: expect.any(Number),
      },
    });
    // Refused, it holds no slot: the count stays one.
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toMatchObject({ active: 1 });
    // Nor is it listed as active: no more runs are shown than the limit lets in.
    const listed = await active(w);
    expect(listed.runs.map(({ run }) => run)).toEqual([ref(a.run)]);
    expect(listed.mergeOrder).toEqual([ref(a.run)]);
    await access(token, { ...a, event: "SessionEnd" });
    // The other session of run a still works in it.
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toMatchObject({ active: 1 });
    await admin.query(
      `UPDATE nodrail.active_sessions SET ended_at = clock_timestamp()
       WHERE run_ref = $1`,
      [ref(a.run)],
    );
    await access(second, {
      run: a.run,
      session: session(),
      event: "SessionEnd",
    });
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
  });

  test("a run whose lease ran out holds nothing, and is admitted again later", async () => {
    const { w, token } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    await elapse(w, 11);
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    // Back after b ends, and again after a ends and resumes: a's session
    // starts again each time, so its rows don't grow with each return.
    await access(token, { ...b, event: "SessionEnd" });
    for (let round = 0; round < 3; round++) {
      expect(
        (await access(token, { ...a, event: "PreToolUse" })).json.run_limit,
      ).toBeNull();
      await access(token, { ...a, event: "SessionEnd" });
    }
    expect(
      (await access(token, { ...a, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    expect(
      await admin.query(
        `SELECT run_ref, ended_at IS NULL AS live FROM nodrail.active_sessions
         WHERE workspace_id = $1 ORDER BY run_ref`,
        [w.id],
      ),
    ).toEqual(
      [
        { run_ref: ref(a.run), live: true },
        { run_ref: ref(b.run), live: false },
      ].sort((x, y) => (x.run_ref < y.run_ref ? -1 : 1)),
    );
    // Nothing is reserved: the registry is the count.
    expect(
      await admin.query(
        "SELECT 1 FROM nodrail.budget_windows WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });

  test("a session whose run key changed keeps its place, never behind its own old run", async () => {
    const { w, token } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    expect(
      (await access(token, { ...a, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    // Its branch moved: the same session, now in another run.
    const moved = { ...a, run: "feat/a-renamed" };
    expect(
      (await access(token, { ...moved, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    expect(
      await admin.query(
        `SELECT run_ref, ended_at IS NULL AS live FROM nodrail.active_sessions
         WHERE workspace_id = $1`,
        [w.id],
      ),
    ).toEqual([{ run_ref: ref(moved.run), live: true }]);
    // Another run still finds the limit full.
    expect(
      (
        await access(token, {
          run: "feat/b",
          session: session(),
          event: "PreToolUse",
        })
      ).json.run_limit,
    ).toMatchObject({ active: 1, holder: { run: ref(moved.run) } });
  });

  test("admission waits on a lock briefly, and leaves the request's own lock timeout as it was", async () => {
    const { token } = await coordinated(1);
    const settings = await withRuntime(
      token,
      "policy:read",
      async (context) => {
        await context.manager.query("SET LOCAL lock_timeout = '7s'");
        await admitRun(
          context,
          { run: "feat/a", session: session(), event: "PreToolUse" },
          { digest: null },
        );
        const [row] = await context.manager.query(
          "SELECT current_setting('lock_timeout') AS lock_timeout",
        );
        return row.lock_timeout;
      },
    );
    expect(settings).toBe("7s");
  });

  test("a newly published run limit counts the runs already active, at once", async () => {
    const w = await createWorkspace();
    const bot = await createAgent(w, "bot");
    await publish(w);
    const token = await issueToken(w, bot);
    const [a, b, c] = ["feat/a", "feat/b", "feat/c"].map((run) => ({
      run,
      session: session(),
    }));
    // Three runs at work before any limit, a the first and c the last.
    for (const place of [a, b, c]) {
      await access(token, { ...place, event: "PreToolUse" });
      await admin.query(
        `UPDATE nodrail.active_sessions
         SET started_at = started_at - make_interval(secs => $2)
         WHERE workspace_id = $1 AND run_ref = $3`,
        [w.id, place === a ? 30 : place === b ? 20 : 10, ref(place.run)],
      );
    }
    await publish(w, POLICY(2));
    // A new run is refused by its first call: two of two are active already.
    const d = { run: "feat/d", session: session() };
    expect(
      (await access(token, { ...d, event: "PreToolUse" })).json.run_limit,
    ).toMatchObject({
      id: "runs",
      max: 2,
      active: 3,
      across: "environment",
      holder: { run: ref(a.run) },
    });
    // Of the runs already at work, the first two go on and the third waits.
    expect(
      (await access(token, { ...a, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    expect(
      (await access(token, { ...c, event: "PreToolUse" })).json.run_limit,
    ).toMatchObject({ id: "runs", max: 2, active: 2 });
    // Once one of them ends, the waiting run goes on.
    await access(token, { ...a, event: "SessionEnd" });
    expect(
      (await access(token, { ...c, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
  });

  test("a paused agent takes no slot", async () => {
    const { w, token } = await coordinated(1);
    await withWorkspace(w.owner, w.id, (context) => pauseAgent(context, "bot"));
    const answer = await access(token, {
      run: "feat/paused",
      session: session(),
      event: "PreToolUse",
    });
    expect(answer.json).toMatchObject({ paused: true, run_limit: null });
    expect(
      await admin.query(
        "SELECT 1 FROM nodrail.budget_reservations WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
    // Denied every call, it does no work: it isn't listed as active.
    expect((await active(w)).runs).toEqual([]);
  });

  test("without run limits nothing is reserved", async () => {
    const w = await createWorkspace();
    const bot = await createAgent(w, "bot");
    await publish(w);
    const token = await issueToken(w, bot);
    expect(
      (
        await access(token, {
          run: "feat/x",
          session: session(),
          event: "PreToolUse",
        })
      ).json.run_limit,
    ).toBeNull();
    expect(
      await admin.query(
        "SELECT 1 FROM nodrail.budget_windows WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });
});

/** One session per value of a declared `issue` key, with these fields on the limit. */
const PER_ISSUE = (fields = "") => `- required_engine_version: 6
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE], share: cloud }
- rule: Anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
${fields}`;

async function perIssue(fields = "") {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const other = await createAgent(w, "other");
  await publish(w, PER_ISSUE(fields));
  return {
    w,
    token: await issueToken(w, bot),
    second: await issueToken(w, other),
  };
}

const onIssue = (
  token: string,
  place: { run: string; session: string },
  issue?: string,
  event = "PreToolUse",
) => access(token, { ...place, event }, issue ? { "key.issue": issue } : {});

describe("max_active_runs per: brief.customer_ref", () => {
  const grouped = (mode = "") => `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- rule: Anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
${mode}`;
  /** A workspace with the policy published, and a token of its agent. */
  const published = async (policy: string) => {
    const w = await createWorkspace();
    const bot = await createAgent(w, "bot");
    await publish(w, policy);
    return { w, token: await issueToken(w, bot) };
  };
  const activeSessions = async (w: { id: string }, run: string) =>
    admin.query(
      `SELECT count(*)::int AS n FROM nodrail.active_sessions
       WHERE workspace_id = $1 AND run_ref = $2`,
      [w.id, ref(run)],
    );

  /** A dispatch of `place`'s session: its call, and its brief value's digest. */
  const dispatched = (
    token: string,
    place: { run: string; session: string },
    call: string,
    customer?: string,
  ) =>
    access(
      token,
      { ...place, event: "PreToolUse" },
      {
        call,
        dispatch: "1",
        ...(customer ? { "brief.customer_ref": sha(customer) } : {}),
      },
    );
  /** The dispatch's outcome, which gives its place back. */
  const finished = (
    token: string,
    place: { run: string; session: string },
    call: string,
  ) => access(token, { ...place, event: "PostToolUse" }, { call });
  const held = async (w: { id: string }) =>
    (
      await admin.query(
        `SELECT count(*)::int AS n FROM nodrail.active_dispatches
         WHERE workspace_id = $1`,
        [w.id],
      )
    )[0].n;

  test("counts each dispatch per brief value, never other calls, until its outcome", async () => {
    const { w, token } = await published(grouped());
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    // Reads, edits and heartbeats go on, and keep the session active.
    for (const event of ["PreToolUse", "UserPromptSubmit", "SessionStart"]) {
      const answer = await access(token, { ...a, event });
      expect(answer.status).toBe(200);
      expect(answer.json.run_limit).toBeNull();
      expect(answer.json.run_limit_warning).toBeUndefined();
    }
    expect(await activeSessions(w, a.run)).toEqual([{ n: 1 }]);
    expect(
      (await dispatched(token, a, "claude-code:d1", "acme")).json.run_limit,
    ).toBeNull();
    // The same call asked again keeps its place.
    expect(
      (await dispatched(token, a, "claude-code:d1", "acme")).json.run_limit,
    ).toBeNull();
    expect(await held(w)).toBe(1);
    // Another dispatch on the same value waits, its value never named.
    await access(token, { ...b, event: "PreToolUse" });
    const refused = await dispatched(token, b, "claude-code:d2", "acme");
    expect(refused.json.run_limit).toEqual({
      id: "one-per-customer",
      max: 1,
      active: 1,
      across: "project",
      per: "brief.customer_ref",
      holder: {
        run: ref(a.run),
        idle_seconds: expect.any(Number),
        expires_in_seconds: expect.any(Number),
      },
    });
    // A refused dispatch leaves its session's own place alone.
    expect(await activeSessions(w, b.run)).toEqual([{ n: 1 }]);
    expect(
      (await dispatched(token, b, "claude-code:d3", "globex")).json.run_limit,
    ).toBeNull();
    // Its outcome gives it back; nothing but digests is kept.
    await finished(token, a, "claude-code:d1");
    expect(
      (await dispatched(token, b, "claude-code:d2", "acme")).json.run_limit,
    ).toBeNull();
    const digests = await admin.query(
      `SELECT value_digest FROM nodrail.active_dispatches
       WHERE workspace_id = $1 ORDER BY value_digest`,
      [w.id],
    );
    expect(digests).toEqual(
      // Salted by workspace: the digest of its id and of what the hook sent.
      [
        { value_digest: sha(`${w.id}\n${sha("acme")}`) },
        { value_digest: sha(`${w.id}\n${sha("globex")}`) },
      ].sort((x, y) => (x.value_digest < y.value_digest ? -1 : 1)),
    );
  });

  test("a turn's end gives back its session's dispatches, and a lease runs out", async () => {
    const { w, token } = await published(grouped());
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    await dispatched(token, a, "claude-code:d1", "acme");
    await access(token, { ...a, event: "Stop" });
    expect(
      (await dispatched(token, b, "claude-code:d2", "acme")).json.run_limit,
    ).toBeNull();
    await access(token, { ...b, event: "SessionEnd" });
    expect(await held(w)).toBe(0);
    // A crashed session's dispatch runs out with its lease, and the sweep
    // removes it.
    await dispatched(token, a, "claude-code:d3", "acme");
    await admin.query(
      `UPDATE nodrail.active_dispatches
       SET started_at = started_at - interval '20 minutes',
           lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      (await dispatched(token, b, "claude-code:d4", "acme")).json.run_limit,
    ).toBeNull();
    expect(
      (await sweepCoordination()).coordination.dispatches,
    ).toBeGreaterThanOrEqual(1);
    expect(await held(w)).toBe(1);
  });

  test("a dispatch's lease is the long one, and lasts through its session's silence", async () => {
    const { w, token } = await published(grouped());
    const a = { run: "feat/a", session: session() };
    await dispatched(token, a, "claude-code:d1", "acme");
    const [lease] = await admin.query(
      `SELECT EXTRACT(EPOCH FROM lease_expires_at - clock_timestamp())::float8 AS left
       FROM nodrail.active_dispatches WHERE workspace_id = $1`,
      [w.id],
    );
    expect(DISPATCH_LEASE_SECONDS).toBe(3600);
    expect(lease.left).toBeGreaterThan(DISPATCH_LEASE_SECONDS - 60);
    expect(lease.left).toBeLessThanOrEqual(DISPATCH_LEASE_SECONDS);
    // 45 silent minutes: the session's own lease ran out, the dispatch holds.
    await elapse(w, 45);
    await admin.query(
      `UPDATE nodrail.active_dispatches
       SET started_at = started_at - interval '45 minutes',
           lease_expires_at = lease_expires_at - interval '45 minutes'
       WHERE workspace_id = $1`,
      [w.id],
    );
    const b = { run: "feat/b", session: session() };
    expect(
      (await dispatched(token, b, "claude-code:d2", "acme")).json.run_limit,
    ).toMatchObject({ id: "one-per-customer", active: 1 });
  });

  test("the next prompt and a resume end a session's dispatches; a compaction doesn't", async () => {
    const { w, token } = await published(grouped());
    const a = { run: "feat/a", session: session() };
    await dispatched(token, a, "claude-code:d1", "acme");
    // Interrupted with Esc: no Stop; the person types again.
    await access(token, { ...a, event: "UserPromptSubmit" });
    expect(await held(w)).toBe(0);
    // The session isn't refused by what it held before.
    expect(
      (await dispatched(token, a, "claude-code:d2", "acme")).json.run_limit,
    ).toBeNull();
    await access(token, { ...a, event: "SessionStart" });
    expect(await held(w)).toBe(1);
    await access(token, { ...a, event: "SessionStart" }, { resume: "1" });
    expect(await held(w)).toBe(0);
  });

  test("a dispatch with no value is refused with missing: deny, else not counted", async () => {
    const denied = await published(grouped());
    const place = { run: "feat/a", session: session() };
    expect(
      (await dispatched(denied.token, place, "claude-code:d1")).json.run_limit,
    ).toEqual({
      id: "one-per-customer",
      max: 1,
      active: 0,
      across: "project",
      per: "brief.customer_ref",
      missing_value: true,
    });
    const skipped = await published(grouped().replace("  missing: deny\n", ""));
    for (const call of ["claude-code:d1", "claude-code:d2"])
      expect(
        (await dispatched(skipped.token, place, call)).json.run_limit,
      ).toBeNull();
    expect(await held(skipped.w)).toBe(0);
  });

  test("a limit that only warns lets the dispatch in, counted", async () => {
    const { w, token } = await published(grouped("  mode: warn\n"));
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    expect(
      (await access(token, { ...a, event: "PreToolUse" })).json
        .run_limit_warning,
    ).toBeUndefined();
    await dispatched(token, a, "claude-code:d1", "acme");
    const warned = await dispatched(token, b, "claude-code:d2", "acme");
    expect(warned.json.run_limit).toBeNull();
    expect(warned.json.run_limit_warning).toMatchObject({
      id: "one-per-customer",
      active: 1,
    });
    expect(await held(w)).toBe(2);
  });

  test("dispatch is only ever 1, and a brief value only a digest", async () => {
    const { token } = await published(grouped());
    const place = { run: "feat/x", session: session(), event: "PreToolUse" };
    expect((await access(token, place, { dispatch: "yes" })).status).toBe(422);
    expect(
      (
        await access(token, place, {
          dispatch: "1",
          "brief.customer_ref": "acme",
        })
      ).status,
    ).toBe(422);
  });
});

describe("max_active_runs per: key.issue", () => {
  test("a run keeps the value it was first counted under", async () => {
    const { w, token, second } = await perIssue();
    const a = { run: "feat/a", session: session() };
    await onIssue(token, a, "ENG-1");
    // A hook before 0.18.0 could name another value for the same run later.
    expect((await onIssue(token, a, "ENG-2")).json.run_limit).toBeNull();
    expect(
      await admin.query(
        `SELECT keys FROM nodrail.active_sessions WHERE workspace_id = $1`,
        [w.id],
      ),
    ).toEqual([{ keys: { issue: "ENG-1" } }]);
    const b = { run: "feat/b", session: session() };
    expect((await onIssue(second, b, "ENG-1")).json.run_limit).toMatchObject({
      value: "ENG-1",
    });
    const c = { run: "feat/c", session: session() };
    expect((await onIssue(second, c, "ENG-2")).json.run_limit).toBeNull();
  });

  test("a second session on the issue is refused, even on the same branch, naming the live run", async () => {
    const { w, token, second } = await perIssue();
    await dispatch(token, "dev", { key: "feat/ENG-1-login" });
    const a = { run: "feat/ENG-1-login", session: session() };
    const b = { run: "feat/ENG-1-login", session: session() };
    expect(
      (await onIssue(token, a, "ENG-1", "SessionStart")).json,
    ).toMatchObject({ run_limit: null });
    await elapse(w, 3);
    const refused = await onIssue(second, b, "ENG-1");
    expect(refused.json.run_limit).toEqual({
      id: "solo",
      max: 1,
      active: 1,
      across: "project",
      per: "key.issue",
      value: "ENG-1",
      holder: {
        run: "feat/ENG-1-login",
        idle_seconds: expect.any(Number),
        expires_in_seconds: expect.any(Number),
      },
    });
    const { holder } = refused.json.run_limit as unknown as {
      holder: { idle_seconds: number; expires_in_seconds: number };
    };
    expect(holder.idle_seconds).toBeGreaterThanOrEqual(179);
    expect(holder.idle_seconds).toBeLessThan(240);
    expect(holder.expires_in_seconds).toBeGreaterThan(400);
    expect(holder.expires_in_seconds).toBeLessThanOrEqual(421);
    // The holder goes on, again and again; the refused session isn't listed.
    for (let call = 0; call < 2; call++)
      expect((await onIssue(token, a, "ENG-1")).json.run_limit).toBeNull();
    expect((await onIssue(second, b, "ENG-1")).json.run_limit).toMatchObject({
      active: 1,
    });
    expect(
      await admin.query(
        `SELECT count(*)::int AS n FROM nodrail.active_sessions
         WHERE workspace_id = $1 AND keys->>'issue' = 'ENG-1'`,
        [w.id],
      ),
    ).toEqual([{ n: 1 }]);
    // Once it ends, the next session takes the issue.
    await onIssue(token, a, "ENG-1", "SessionEnd");
    expect((await onIssue(second, b, "ENG-1")).json.run_limit).toBeNull();
    expect((await onIssue(token, a, "ENG-1")).json.run_limit).toMatchObject({
      value: "ENG-1",
      active: 1,
    });
  });

  test("two new sessions at once can't both take the issue's last place", async () => {
    const { token, second } = await perIssue();
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        onIssue(
          index % 2 ? second : token,
          { run: "feat/race", session: session() },
          "ENG-8",
        ),
      ),
    );
    // Each is let in, refused, or (its window busy) told to retry.
    const admitted = answers.filter(
      ({ status, json }) => status === 200 && json.run_limit === null,
    );
    expect(admitted).toHaveLength(1);
    for (const { status, json } of answers)
      if (status === 200 && json.run_limit)
        expect(json.run_limit).toMatchObject({ value: "ENG-8", active: 1 });
  });

  test("a session whose lease ran out lets the next one in, and is then refused itself", async () => {
    const { w, token } = await perIssue();
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    await onIssue(token, a, "ENG-2");
    // An unrecorded run is named by its digest.
    expect((await onIssue(token, b, "ENG-2")).json.run_limit).toMatchObject({
      holder: { run: ref(a.run) },
    });
    await elapse(w, 11);
    expect((await onIssue(token, b, "ENG-2")).json.run_limit).toBeNull();
    expect((await onIssue(token, a, "ENG-2")).json.run_limit).toMatchObject({
      holder: { run: ref(b.run) },
    });
  });

  test("a stopped run lets go of its value", async () => {
    const { w, token } = await perIssue();
    await dispatch(token, "dev", { key: "feat/a" });
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    await onIssue(token, a, "ENG-3");
    expect((await onIssue(token, b, "ENG-3")).json.run_limit).not.toBeNull();
    await admin.query(
      `UPDATE nodrail.runs SET stopped_at = now(), stop_reason = 'duplicate',
         stopped_by = $2
       WHERE workspace_id = $1 AND key = 'feat/a'`,
      [w.id, w.owner.userId],
    );
    expect((await onIssue(token, b, "ENG-3")).json.run_limit).toBeNull();
  });

  test("a run stopped after its session's only heartbeat lets go of its value", async () => {
    // The session's one call is checked before its run is recorded: the
    // heartbeat finds no run row, so the session carries no run id.
    const { w, token } = await perIssue();
    const a = { run: "feat/early", session: session() };
    const b = { run: "feat/later", session: session() };
    await onIssue(token, a, "ENG-6");
    await dispatch(token, "dev", { key: a.run });
    expect(
      await admin.query(
        `SELECT run_id FROM nodrail.active_sessions
         WHERE workspace_id = $1 AND run_ref = $2`,
        [w.id, ref(a.run)],
      ),
    ).toEqual([{ run_id: null }]);
    expect((await onIssue(token, b, "ENG-6")).json.run_limit).toMatchObject({
      holder: { run: a.run },
    });
    await admin.query(
      `UPDATE nodrail.runs SET stopped_at = now(), stop_reason = 'duplicate',
         stopped_by = $2
       WHERE workspace_id = $1 AND key = $3`,
      [w.id, w.owner.userId, a.run],
    );
    expect((await onIssue(token, b, "ENG-6")).json.run_limit).toBeNull();
  });

  test("other values and runs with no value aren't limited", async () => {
    const { w, token } = await perIssue();
    await onIssue(token, { run: "feat/a", session: session() }, "ENG-4");
    expect(
      (await onIssue(token, { run: "feat/b", session: session() }, "ENG-5"))
        .json.run_limit,
    ).toBeNull();
    for (let n = 0; n < 2; n++)
      expect(
        (await onIssue(token, { run: "feat/c", session: session() })).json
          .run_limit,
      ).toBeNull();
    // Nothing is reserved: the registry is the count.
    expect(
      await admin.query(
        "SELECT 1 FROM nodrail.budget_reservations WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });

  test("missing: deny refuses a run with no value for the key", async () => {
    const { token } = await perIssue("  missing: deny\n");
    const place = { run: "feat/a", session: session() };
    expect((await onIssue(token, place)).json.run_limit).toEqual({
      id: "solo",
      max: 1,
      active: 0,
      across: "project",
      per: "key.issue",
      missing_value: true,
    });
    expect((await onIssue(token, place, "ENG-6")).json.run_limit).toBeNull();
  });

  test("with mode: warn the second session goes ahead, told so, and is active", async () => {
    const { w, token } = await perIssue("  mode: warn\n");
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/a", session: session() };
    await onIssue(token, a, "ENG-7");
    const warned = await onIssue(token, b, "ENG-7");
    expect(warned.json).toMatchObject({
      run_limit: null,
      run_limit_warning: {
        id: "solo",
        per: "key.issue",
        value: "ENG-7",
        active: 1,
      },
    });
    expect(
      await admin.query(
        `SELECT count(*)::int AS n FROM nodrail.active_sessions
         WHERE workspace_id = $1 AND keys->>'issue' = 'ENG-7' AND ended_at IS NULL`,
        [w.id],
      ),
    ).toEqual([{ n: 2 }]);
    // The first is still the one ahead: it isn't warned.
    expect((await onIssue(token, a, "ENG-7")).json).not.toHaveProperty(
      "run_limit_warning",
    );
  });

  test("a full limit across the environment that only warns lets a run in behind the one ahead", async () => {
    const w = await createWorkspace();
    const bot = await createAgent(w, "bot");
    await publish(
      w,
      POLICY(1).replace(
        "  across: environment\n",
        "  across: environment\n  mode: warn\n",
      ),
    );
    const token = await issueToken(w, bot);
    await access(token, {
      run: "feat/a",
      session: session(),
      event: "PreToolUse",
    });
    const warned = await access(token, {
      run: "feat/b",
      session: session(),
      event: "PreToolUse",
    });
    expect(warned.json).toMatchObject({
      run_limit: null,
      run_limit_warning: {
        id: "runs",
        max: 1,
        active: 1,
        across: "environment",
      },
    });
    // Both are active; the first is still the one ahead, so it isn't warned.
    expect(
      await admin.query(
        `SELECT count(*)::int AS n FROM nodrail.active_sessions
         WHERE workspace_id = $1 AND ended_at IS NULL`,
        [w.id],
      ),
    ).toEqual([{ n: 2 }]);
    expect(
      (
        await access(token, {
          run: "feat/a",
          session: session(),
          event: "PreToolUse",
        })
      ).json,
    ).not.toHaveProperty("run_limit_warning");
  });
});

/** Two runs of the coordinated workspace, the first one dispatched by its key. */
async function twoRuns() {
  const world = await coordinated(5);
  await dispatch(world.token, "dev", { key: "feat/a" });
  const a = { run: "feat/a", session: session() };
  const b = { run: "feat/b", session: session() };
  return { ...world, a, b };
}

describe("overlaps and path locks", () => {
  test("runs that touch the same paths conflict, and merge in order of fewest overlaps", async () => {
    const { w, token, second } = await coordinated(5);
    const runs = ["feat/a", "feat/b", "feat/c"].map((run) => ({
      run,
      session: session(),
    }));
    for (const run of runs)
      await access(token, { ...run, event: "PreToolUse" });
    const [p1, p2, p3] = ["src/a.ts", "src/b.ts", "src/c.ts"].map(sha);
    expect(
      (await touches(token, { ...runs[0], paths: [p1, p2], locks: [] })).json,
    ).toEqual({ locks: [] });
    await touches(second, { ...runs[1], paths: [p1, p2, p1], locks: [] });
    await touches(token, { ...runs[2], paths: [p2, p3], locks: [] });
    await touches(token, { ...runs[0], paths: [p1], locks: [] });
    const found = await active(w);
    const name = (key: string) => ref(key);
    expect(found.conflicts).toEqual(
      expect.arrayContaining([
        {
          runs: expect.arrayContaining([name("feat/a"), name("feat/b")]),
          paths: 2,
        },
        {
          runs: expect.arrayContaining([name("feat/a"), name("feat/c")]),
          paths: 1,
        },
        {
          runs: expect.arrayContaining([name("feat/b"), name("feat/c")]),
          paths: 1,
        },
      ]),
    );
    expect(found.runs.every((run) => run.overlaps === 2)).toBe(true);
    // All overlap twice: the oldest first.
    await admin.query(
      `UPDATE nodrail.active_sessions SET started_at = started_at - interval '1 hour'
       WHERE run_ref = $1`,
      [name("feat/c")],
    );
    expect((await active(w)).mergeOrder[0]).toBe(name("feat/c"));
    const [counted] = await admin.query(
      `SELECT touches FROM nodrail.run_touches WHERE run_ref = $1 AND path_digest = $2`,
      [name("feat/a"), p1],
    );
    expect(counted.touches).toBe(2);
    // A run that ended is no longer in conflict.
    await access(token, { ...runs[1]!, event: "SessionEnd" });
    const after = await active(w);
    expect(after.runs).toHaveLength(2);
    expect(after.conflicts).toEqual([
      {
        runs: expect.arrayContaining([name("feat/a"), name("feat/c")]),
        paths: 1,
      },
    ]);
  });

  test("a path lock goes to the first active run; another is told who holds it until it is free", async () => {
    const { w, token, second, a, b } = await twoRuns();
    const path = [sha("db/migrations/1.ts")];
    await access(token, { ...a, event: "PreToolUse" });
    expect(
      (await touches(token, { ...a, paths: path, locks: ["migrations"] })).json,
    ).toEqual({
      locks: [
        { id: "migrations", state: "granted", holder_run: null, fresh: true },
      ],
    });
    expect(
      (await touches(second, { ...b, paths: path, locks: ["migrations"] }))
        .json,
    ).toEqual({
      locks: [{ id: "migrations", state: "held", holder_run: "feat/a" }],
    });
    // The holder asks again: still its own.
    expect(
      (await touches(token, { ...a, paths: path, locks: ["migrations"] })).json
        .locks[0].state,
    ).toBe("granted");
    // Its lock runs out: the other run takes it over.
    await admin.query(
      `UPDATE nodrail.path_locks SET acquired_at = acquired_at - interval '1 hour',
         expires_at = clock_timestamp() - interval '1 second' WHERE workspace_id = $1`,
      [w.id],
    );
    expect(await askLock(second, b, path)).toEqual({
      id: "migrations",
      state: "granted",
      holder_run: null,
      fresh: true,
    });
    // When the holder's last session ends, its locks are free at once.
    await access(second, { ...b, event: "SessionEnd" });
    expect(
      (await touches(token, { ...a, paths: path, locks: ["migrations"] })).json
        .locks[0].state,
    ).toBe("granted");
  });

  test("a change that never ran gives back its touch and the lock it took, and nothing it held before", async () => {
    const { w, token, second } = await coordinated(5);
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    const path = [sha("db/migrations/1.ts")];
    const counts = async () =>
      (
        await admin.query(
          `SELECT touches FROM nodrail.run_touches
           WHERE workspace_id = $1 ORDER BY touches`,
          [w.id],
        )
      ).map((row: { touches: number }) => row.touches);
    await access(token, { ...a, event: "PreToolUse" });
    await access(second, { ...b, event: "PreToolUse" });
    // A's edit is refused by its host after it took the lock: given back,
    // B gets the lock, and no overlap or touch is left of A's.
    await touches(token, { ...a, paths: path, locks: ["migrations"] });
    expect(
      (await release(token, { ...a, paths: path, locks: ["migrations"] })).json,
    ).toEqual({ released: true });
    expect(await counts()).toEqual([]);
    expect(await askLock(second, b, path)).toMatchObject({
      state: "granted",
      fresh: true,
    });
    // B's second change fails: its first change's touch and its lock stand
    // (the hook names no lock the run held already).
    expect(await askLock(second, b, path)).toEqual({
      id: "migrations",
      state: "granted",
      holder_run: null,
    });
    await release(second, { ...b, paths: path, locks: [] });
    expect(await counts()).toEqual([1]);
    expect(await askLock(token, a, path)).toMatchObject({ state: "held" });
    // A release names only its own run's lock: A can't free B's.
    await release(token, { ...a, paths: [], locks: ["migrations"] });
    expect((await askLock(token, a)).state).toBe("held");
  });

  test("a change a held lock denies counts no touch and takes no other lock", async () => {
    const { w, token, second, a, b } = await twoRuns();
    await access(token, { ...a, event: "PreToolUse" });
    await access(second, { ...b, event: "PreToolUse" });
    const locked = sha("db/migrations/1.ts");
    await touches(token, { ...a, paths: [locked], locks: ["migrations"] });
    // B's change names a free lock and A's: A's is held, so the hook denies
    // it and it never runs. Nothing of it stays: no touch, no lock.
    expect(
      (
        await touches(second, {
          ...b,
          paths: [locked, sha("docs/1.md")],
          locks: ["docs", "migrations"],
        })
      ).json.locks.find((lock: { id: string }) => lock.id === "migrations"),
    ).toEqual({ id: "migrations", state: "held", holder_run: "feat/a" });
    expect(
      await admin.query(
        `SELECT run_ref FROM nodrail.run_touches WHERE workspace_id = $1`,
        [w.id],
      ),
    ).toHaveLength(1);
    expect(
      (
        await admin.query(
          `SELECT lock_key FROM nodrail.path_locks WHERE workspace_id = $1`,
          [w.id],
        )
      ).map((row: { lock_key: string }) => row.lock_key),
    ).toEqual(["migrations"]);
    // The free lock B named is still free for anyone.
    expect(
      (await touches(token, { ...a, paths: [], locks: ["docs"] })).json.locks,
    ).toEqual([
      { id: "docs", state: "granted", holder_run: null, fresh: true },
    ]);
  });

  test("only paths of one repository overlap, and a lock holds only its own repository's paths", async () => {
    const { w, token, second } = await coordinated(5);
    const [a, b, c] = ["feat/a", "feat/b", "feat/c"].map((run) => ({
      run,
      session: session(),
    }));
    for (const run of [a, b, c])
      await access(token, { ...run!, event: "PreToolUse" });
    // The same files by name, in two repositories.
    const files = ["README.md", "package.json", "db/migrations/1.ts"].map(sha);
    const lock = (run: object, repository: string, by = token) =>
      touches(by, { ...run, repository, paths: files, locks: ["migrations"] });
    expect((await lock(a!, REPO)).json.locks[0].state).toBe("granted");
    expect((await lock(b!, OTHER_REPO, second)).json.locks[0].state).toBe(
      "granted",
    );
    expect((await active(w)).conflicts).toEqual([]);
    // The same repository: the lock is a's, and c's change it denies
    // counts nothing; c's other changes there conflict with a's.
    expect((await lock(c!, REPO)).json.locks[0]).toEqual({
      id: "migrations",
      state: "held",
      holder_run: ref(a!.run),
    });
    expect((await active(w)).conflicts).toEqual([]);
    await touches(token, {
      ...c!,
      repository: REPO,
      paths: files.slice(0, 2),
      locks: [],
    });
    const found = await active(w);
    expect(found.conflicts).toEqual([
      { runs: expect.arrayContaining([ref(a!.run), ref(c!.run)]), paths: 2 },
    ]);
    expect(found.mergeOrder[0]).toBe(ref(b!.run));
    // The touches keep the repository's digest, never its name.
    const kept = await admin.query(
      "SELECT DISTINCT repository FROM nodrail.run_touches WHERE workspace_id = $1",
      [w.id],
    );
    expect(
      kept.map((row: { repository: string }) => row.repository).sort(),
    ).toEqual([REPO, OTHER_REPO].sort());
  });

  test("a run named by a session id is shown, and named to a lock's other askers, by its digest", async () => {
    const { w, token, second } = await coordinated(5);
    const key = `session:${randomUUID()}`;
    await dispatch(token, "dev", { key });
    const a = { run: key, session: session() };
    const b = { run: "feat/b", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    const path = [sha("db/migrations/1.ts")];
    const readme = [sha("README.md")];
    await touches(token, {
      ...a,
      paths: [...path, ...readme],
      locks: ["migrations"],
    });
    await access(second, { ...b, event: "PreToolUse" });
    const held = await touches(second, {
      ...b,
      paths: path,
      locks: ["migrations"],
    });
    await touches(second, { ...b, paths: readme, locks: [] });
    expect(held.json.locks[0]).toEqual({
      id: "migrations",
      state: "held",
      holder_run: ref(key),
    });
    const found = await active(w);
    expect(found.runs.find(({ runId }) => runId)).toMatchObject({
      run: ref(key),
    });
    expect(found.conflicts[0]!.runs).toContain(ref(key));
    expect(JSON.stringify({ found, held: held.json })).not.toContain(
      key.slice("session:".length),
    );
  });

  test("a heartbeat keeps the run's locks held", async () => {
    const { w, token } = await coordinated(5);
    const a = { run: "feat/a", session: session() };
    await touches(token, { ...a, paths: [], locks: ["migrations"] });
    await admin.query(
      `UPDATE nodrail.path_locks SET acquired_at = acquired_at - interval '1 hour',
         expires_at = clock_timestamp() + interval '1 minute' WHERE workspace_id = $1`,
      [w.id],
    );
    await access(token, { ...a, event: "PreToolUse" });
    const [lock] = await admin.query(
      `SELECT expires_at > clock_timestamp() + interval '9 minutes' AS renewed
       FROM nodrail.path_locks WHERE workspace_id = $1`,
      [w.id],
    );
    expect(lock.renewed).toBe(true);
  });

  test("touches take digests only and refuse anything else", async () => {
    const { token } = await coordinated();
    const run = { run: "feat/a", session: session() };
    for (const body of [
      { ...run, paths: ["src/a.ts"], locks: [] },
      { ...run, paths: [], locks: ["Bad Id"] },
      {
        ...run,
        paths: Array.from({ length: 51 }, (_, i) => sha(String(i))),
        locks: [],
      },
      { ...run, paths: [], locks: [], extra: true },
      { ...run, paths: [], locks: [], repository: "github.com/acme/app" },
    ])
      expect((await touches(token, body)).status).toBe(422);
  });
});

describe("an enrolled project next to installations for the whole environment", () => {
  const REVISION = "a".repeat(64);
  const PROJECT_POLICY = POLICY(1).replace(
    "across: environment",
    "across: project",
  );

  /**
   * A workspace whose environment's policy is managed by an enrolled
   * project (its installation is `project`), with another installation
   * enrolled for the whole environment (`environment`).
   */
  async function enrolled(policy = PROJECT_POLICY) {
    const w = await createWorkspace();
    const host = await createAgent(w, "host", [w.owner]);
    const plain = await createAgent(w, "plain");
    const project = randomUUID();
    await admin.query(
      `UPDATE nodrail.installations SET enrollment_project_id = $2,
         enrollment_machine_id = $3 WHERE id = $1`,
      [host.installationId, project, randomUUID()],
    );
    await withWorkspace(w.owner, w.id, async (context) => {
      const pinned = await plan(context, w.environmentId, policy);
      expect(pinned.issues).toEqual([]);
      await publishPlanned(context, w.environmentId, pinned, {
        source: policy,
        managed: {
          project_id: project,
          revision: REVISION,
          policy_revision: sha(policy),
        },
      });
      await publishIntendedRevision(context, ENV, {
        project_id: project,
        project: "app",
        revision: REVISION,
        files: [],
      });
    });
    const pin = {
      policy_digest: sha(policy),
      workspace_revision: REVISION,
    };
    return {
      w,
      project,
      tokens: {
        project: await issueToken(w, host),
        environment: await issueToken(w, plain),
      },
      check: (token: string, place: { run: string; session: string }) =>
        access(token, { ...place, event: "PreToolUse" }, pin),
    };
  }

  test("a limit across the environment never names another project's run", async () => {
    const { tokens, check } = await enrolled(POLICY(1));
    const p1 = { run: "feat/p1", session: session() };
    // Named by its page in the console, where its name isn't sent.
    const e1 = { run: "session:e1", session: session() };
    await dispatch(tokens.environment, "dev", { key: e1.run });
    expect((await check(tokens.environment, e1)).json.run_limit).toBeNull();
    const refused = await check(tokens.project, p1);
    expect(refused.json.run_limit).toMatchObject({
      id: "runs",
      active: 1,
      across: "environment",
      holder: { run: null },
    });
    expect(JSON.stringify(refused.json)).not.toContain(ref(e1.run));
    expect(refused.json.run_limit).not.toHaveProperty("holder.url");
    // Its lease is renewed as it works: no latest end is claimed.
    expect(refused.json.run_limit).not.toHaveProperty("retry_after");
  });

  test("two hosts of a project, one pinned to counting a limit across it and one across the environment, never pass it together", async () => {
    const { w, project, tokens } = await enrolled();
    const other = await createAgent(w, "second-host", [w.owner]);
    await admin.query(
      `UPDATE nodrail.installations SET enrollment_project_id = $2,
         enrollment_machine_id = $3 WHERE id = $1`,
      [other.installationId, project, randomUUID()],
    );
    const second = await issueToken(w, other);
    const calls = (across: string) => `- required_engine_version: 12
- run_limit: Heavy
  id: heavy
  max_active_runs: 1
  count: calls
  across: ${across}
  command: { prefix: pnpm test }
`;
    // One host already has the second version, the other still the first.
    for (const policy of [calls("project"), calls("environment")])
      await withWorkspace(w.owner, w.id, async (context) => {
        const planned = await plan(context, w.environmentId, policy);
        expect(planned.issues).toEqual([]);
        await publishPlanned(context, w.environmentId, planned, {
          source: policy,
          managed: {
            project_id: project,
            revision: REVISION,
            policy_revision: sha(policy),
          },
        });
      });
    const ask = (token: string, i: string, across: string) =>
      access(
        token,
        { run: `feat/${i}`, session: session(), event: "PreToolUse" },
        {
          call: `claude-code:${i}`,
          calls: "heavy",
          policy_digest: sha(calls(across)),
          workspace_revision: REVISION,
        },
      );
    for (let round = 0; round < 25; round++) {
      const answers = await Promise.all([
        ask(tokens.project, `p${round}`, "project"),
        ask(second, `e${round}`, "environment"),
      ]);
      const counted = answers.filter(
        ({ json }) =>
          (json as { calls_counted?: string[] }).calls_counted?.length,
      );
      expect(counted.length).toBe(1);
      await admin.query(
        `DELETE FROM nodrail.active_calls WHERE workspace_id = $1`,
        [w.id],
      );
    }
  });

  test("run limits across: project count each project apart from the environment", async () => {
    const { w, project, tokens, check } = await enrolled();
    const p1 = { run: "feat/p1", session: session() };
    const p2 = { run: "feat/p2", session: session() };
    const e1 = { run: "feat/e1", session: session() };
    expect((await check(tokens.project, p1)).json.run_limit).toBeNull();
    // The environment's installation counts in its own window.
    expect((await check(tokens.environment, e1)).json.run_limit).toBeNull();
    expect((await check(tokens.project, p2)).json.run_limit).toMatchObject({
      id: "runs",
      max: 1,
      active: 1,
      across: "project",
      holder: { run: ref(p1.run) },
    });
    // One project's runs, by its real project row; the refused run isn't one.
    const reader = await readerToken(w);
    const listed = await activeRoute(
      new NextRequest(
        `${origin}/api/v1/runs/active?environment=${ENV}&project=${project}`,
        { headers: { authorization: `Bearer ${reader}` } },
      ),
      { params: Promise.resolve({}) },
    );
    expect((await listed.json()).runs).toEqual([
      expect.objectContaining({ run: ref(p1.run), project: "app" }),
    ]);
    expect((await active(w)).runs.map(({ run }) => run).sort()).toEqual(
      [ref(p1.run), ref(e1.run)].sort(),
    );
  });

  test("a project's lock and the environment's are apart; the same repository's files still overlap", async () => {
    const { w, tokens, check } = await enrolled();
    const p1 = { run: "feat/p1", session: session() };
    const e1 = { run: "feat/e1", session: session() };
    await check(tokens.project, p1);
    await check(tokens.environment, e1);
    const files = [sha("db/migrations/1.ts")];
    const take = (token: string, run: object, repository: string) =>
      touches(token, {
        ...run,
        repository,
        paths: files,
        locks: ["migrations"],
      });
    expect((await take(tokens.project, p1, REPO)).json.locks[0].state).toBe(
      "granted",
    );
    expect(
      (await take(tokens.environment, e1, OTHER_REPO)).json.locks[0].state,
    ).toBe("granted");
    // Another project's repository: no conflict.
    expect((await active(w)).conflicts).toEqual([]);
    const scopes = await admin.query(
      "SELECT scope_key FROM nodrail.path_locks WHERE workspace_id = $1 ORDER BY scope_key",
      [w.id],
    );
    expect(scopes).toHaveLength(2);
    expect(
      scopes.every(
        ({ scope_key }: { scope_key: string }) => scope_key !== "environment",
      ),
    ).toBe(true);
    // The environment's installation in the project's repository: a conflict.
    await touches(tokens.environment, { ...e1, paths: files, locks: [] });
    expect((await active(w)).conflicts).toEqual([
      { runs: expect.arrayContaining([ref(p1.run), ref(e1.run)]), paths: 1 },
    ]);
  });
});

describe("settings, reads and the sweep", () => {
  test("an environment's idle threshold is a workspace setting with bounds", async () => {
    const w = await createWorkspace();
    const member = await addMember(w, "viewer");
    expect(
      await withWorkspace(w.owner, w.id, (context) =>
        environmentSettings(context, ENV),
      ),
    ).toEqual({
      environment: ENV,
      idleAfterSeconds: IDLE_AFTER_DEFAULT_SECONDS,
    });
    await expect(
      withWorkspace(member, w.id, (context) =>
        updateEnvironmentSettings(context, ENV, { idleAfterSeconds: 120 }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // At or past the lease, a quiet session would never read idle.
    for (const idleAfterSeconds of [59, 541, ACTIVE_LEASE_SECONDS, 1.5])
      await expect(
        withWorkspace(w.owner, w.id, (context) =>
          updateEnvironmentSettings(context, ENV, { idleAfterSeconds }),
        ),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const issue = (scopes: string[]) =>
      withWorkspace(w.owner, w.id, (context) =>
        createApiToken(context, {
          name: `Token ${scopes.join(" ")}`,
          scopes: scopes as never,
          expiresInDays: 30,
        }),
      );
    const settings = (await issue(["read", "workspace:settings"])).secret;
    const reader = (await issue(["read"])).secret;
    const patch = (secret: string) =>
      environmentPatch(
        new NextRequest(`${origin}/api/v1/environments/${ENV}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ idleAfterSeconds: 420 }),
        }),
        { params: Promise.resolve({ slug: ENV }) },
      );
    expect((await patch(reader)).status).toBe(403);
    const changed = await patch(settings);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({
      environment: ENV,
      idle_after_seconds: 420,
    });
    const read = await environmentRoute(
      new NextRequest(`${origin}/api/v1/environments/${ENV}`, {
        headers: { authorization: `Bearer ${reader}` },
      }),
      { params: Promise.resolve({ slug: ENV }) },
    );
    expect(await read.json()).toEqual({
      environment: ENV,
      idle_after_seconds: 420,
    });
  });

  test("the API lists active runs for a reader, one project's when asked", async () => {
    const { w, token } = await coordinated(5);
    await access(token, {
      run: "feat/a",
      session: session(),
      event: "PreToolUse",
    });
    const reader = await readerToken(w);
    const list = (query: string) =>
      getJson(activeRoute, `${origin}/api/v1/runs/active?${query}`, reader);
    const all = await list(`environment=${ENV}`);
    expect(all.status).toBe(200);
    expect(all.json.runs).toHaveLength(1);
    // The API answers in snake_case, like every other read.
    expect(all.json.merge_order).toEqual([ref("feat/a")]);
    expect(all.json.runs[0]).toMatchObject({
      run_id: null,
      activity: { sessions: 1, idle: false },
    });
    expect((await list(`project=${randomUUID()}`)).json.runs).toEqual([]);
    expect((await list("project=not-a-uuid")).status).toBe(422);
  });

  test("another workspace and an unassigned member see nothing", async () => {
    const { w, token } = await coordinated(5);
    const a = { run: "feat/a", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    await touches(token, { ...a, paths: [sha("x")], locks: ["migrations"] });
    const outsider = await createWorkspace();
    for (const table of ["active_sessions", "run_touches", "path_locks"])
      expect(
        await withWorkspace(outsider.owner, outsider.id, (context) =>
          context.manager.query(`SELECT * FROM nodrail.${table}`),
        ),
        table,
      ).toEqual([]);
    const member = await addMember(w, "viewer");
    expect(
      await readWorkspace(member, w.id, (context) =>
        listActiveRuns(context, ENV),
      ),
    ).toEqual({ runs: [], conflicts: [], mergeOrder: [] });
    for (const table of ["active_sessions", "run_touches", "path_locks"])
      expect(
        await readWorkspace(member, w.id, (context) =>
          context.manager.query(`SELECT * FROM nodrail.${table}`),
        ),
        table,
      ).toEqual([]);
    // An admin sees the whole environment.
    expect(
      (
        await readWorkspace(w.owner, w.id, (context) =>
          listActiveRuns(context, ENV),
        )
      ).runs,
    ).toHaveLength(1);
  });

  test("the sweep ends expired sessions, releases their slots and removes old rows", async () => {
    const { w, token } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    await touches(token, { ...a, paths: [sha("x")], locks: ["migrations"] });
    await admin.query(
      `UPDATE nodrail.active_sessions SET started_at = started_at - interval '2 hours',
         last_seen_at = last_seen_at - interval '2 hours',
         lease_expires_at = clock_timestamp() - interval '1 hour'
       WHERE workspace_id = $1`,
      [w.id],
    );
    // An admission window from before admission queued on a lock, held by
    // no run slot.
    await admin.query(
      `INSERT INTO nodrail.budget_windows
         (workspace_id, environment_id, budget_key, window_key, per, across, unit)
       SELECT workspace_id, environment_id, 'runs', 'active-runs:environment',
              'run', 'environment', 'runs'
       FROM nodrail.active_sessions WHERE workspace_id = $1 LIMIT 1`,
      [w.id],
    );
    const first = await sweepCoordination();
    expect(first.coordination.ended).toBeGreaterThanOrEqual(1);
    expect(first.coordination.windows).toBeGreaterThanOrEqual(1);
    const [session_] = await admin.query(
      "SELECT ended_at FROM nodrail.active_sessions WHERE workspace_id = $1",
      [w.id],
    );
    expect(session_.ended_at).not.toBeNull();
    await admin.query(
      `UPDATE nodrail.active_sessions SET ended_at = ended_at - interval '40 days'
       WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.run_touches SET first_at = first_at - interval '40 days',
         last_at = last_at - interval '40 days' WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.path_locks SET acquired_at = acquired_at - interval '41 days',
         expires_at = clock_timestamp() - interval '40 days' WHERE workspace_id = $1`,
      [w.id],
    );
    await sweepCoordination();
    for (const table of [
      "active_sessions",
      "run_touches",
      "path_locks",
      "budget_windows",
    ])
      expect(
        await admin.query(
          `SELECT 1 FROM nodrail.${table} WHERE workspace_id = $1`,
          [w.id],
        ),
        table,
      ).toEqual([]);
  });

  test("the sweep removes no other budget's reservations or leases", async () => {
    const { w, token } = await coordinated(1);
    await access(token, {
      run: "feat/a",
      session: session(),
      event: "PreToolUse",
    });
    const [slot] = await admin.query(
      `SELECT installation_id AS installation FROM nodrail.active_sessions
       WHERE workspace_id = $1`,
      [w.id],
    );
    // Another lease of the installation, not a run's.
    await admin.query(
      `INSERT INTO nodrail.budget_leases
         (workspace_id, installation_id, call_key, body_digest, policy_digest)
       VALUES ($1, $2, 'claude-code:abc', $3, $3)`,
      [w.id, slot.installation, "a".repeat(64)],
    );
    await sweepCoordination();
    expect(
      (
        await admin.query(
          "SELECT call_key FROM nodrail.budget_leases WHERE workspace_id = $1",
          [w.id],
        )
      ).map((row: { call_key: string }) => row.call_key),
    ).toEqual(["claude-code:abc"]);
  });
});

test("the coordination migration goes up and down", async () => {
  await withScratchDatabase(
    `${backendTestDatabase().database}_coordination`,
    async (urls) => {
      const owner = new DataSource({ type: "postgres", url: urls.owner });
      await owner.initialize();
      try {
        const tables = () =>
          owner.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'nodrail'
               AND table_name IN ('active_sessions', 'run_touches', 'path_locks')
             ORDER BY table_name`,
          );
        const columns = () =>
          owner.query(
            `SELECT table_name, column_name FROM information_schema.columns
             WHERE table_schema = 'nodrail'
               AND ((table_name = 'environments' AND column_name = 'idle_after_seconds')
                 OR (table_name = 'budget_reservations' AND column_name = 'expires_at')
                 OR (table_name = 'run_touches' AND column_name = 'repository'))
             ORDER BY table_name`,
          );
        expect(await tables()).toHaveLength(3);
        expect(await columns()).toHaveLength(3);
        // The idle threshold stays below the lease; the old default and
        // any threshold past the bound come down with it.
        const threshold = async () =>
          (
            await owner.query(
              `SELECT column_default FROM information_schema.columns
               WHERE table_schema = 'nodrail' AND table_name = 'environments'
                 AND column_name = 'idle_after_seconds'`,
            )
          )[0].column_default;
        expect(await threshold()).toBe("300");
        revertMigrationsThrough(urls.owner, "IdleBelowLease");
        expect(await threshold()).toBe("1200");
        const seed = new DataSource({ type: "postgres", url: urls.admin });
        await seed.initialize();
        try {
          const runner = seed.createQueryRunner();
          await runner.query("SET session_replication_role = replica");
          const workspace = randomUUID();
          for (const seconds of [1200, 900, 400])
            await runner.query(
              `INSERT INTO nodrail.environments (id, workspace_id, slug, name, idle_after_seconds)
               VALUES ($1, $2, $3, $3, $4)`,
              [randomUUID(), workspace, `env-${seconds}`, seconds],
            );
          const kept = async () =>
            (
              await runner.query(
                `SELECT idle_after_seconds AS s FROM nodrail.environments
                 WHERE workspace_id = $1 ORDER BY slug`,
                [workspace],
              )
            ).map((row: { s: number }) => row.s);
          runMigrations(urls.owner);
          // In slug order: env-1200, env-400, env-900.
          expect(await kept()).toEqual([300, 400, 540]);
          revertMigrationsThrough(urls.owner, "IdleBelowLease");
          expect(await kept()).toEqual([1200, 400, 540]);
          await runner.release();
        } finally {
          await seed.destroy();
        }
        runMigrations(urls.owner);
        expect(await threshold()).toBe("300");
        revertMigrationsThrough(urls.owner, "CoordinationRepositories");
        expect(await tables()).toHaveLength(3);
        expect(await columns()).toHaveLength(2);
        runMigrations(urls.owner);
        expect(await columns()).toHaveLength(3);
        revertMigrationsThrough(urls.owner, "Coordination");
        expect(await tables()).toEqual([]);
        expect(await columns()).toEqual([]);
        runMigrations(urls.owner);
        expect(await tables()).toHaveLength(3);
        const [rls] = await owner.query(
          `SELECT bool_and(relrowsecurity AND relforcerowsecurity) AS forced
           FROM pg_class WHERE relname IN ('active_sessions', 'run_touches', 'path_locks')`,
        );
        expect(rls.forced).toBe(true);
      } finally {
        await owner.destroy();
      }
    },
  );
}, 120_000);
