// Run limits that count calls, counted by the server across a project or an
// environment: never more than `max` at once however many ask together, the
// same call once, and a place given back only by the session that holds it,
// by what its hook says ended, or by its lease.
import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GET as accessRoute } from "@/app/api/v1/runtime/access/route";
import { RUNTIME_CALLS_PER_MINUTE } from "@/contracts/v1/runtime";
import { transaction, withWorkspace } from "@/server/db/context";
import { pauseAgent } from "@/server/modules/agents";
import { sweepCoordination } from "@/server/maintenance/coordination";
import { dispatch, publish } from "./runs-world";
import {
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
  type TestWorkspace,
} from "./world";

useDatabase();

const origin = "https://control.example.test";
beforeEach(() => vi.stubEnv("APP_ORIGIN", origin));
afterEach(() => vi.unstubAllEnvs());

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ref = (text: string) => sha(text).slice(0, 32);
const session = () => ref(randomUUID());
const callId = (host = "claude-code") =>
  `${host}:${sha(randomUUID()).slice(0, 40)}`;

const limit = (id: string, fields = "", max = 1) => `- run_limit: Limit ${id}
  id: ${id}
  max_active_runs: ${max}
  count: calls
  command: { prefix: pnpm test }
${fields}`;
const POLICY = (...limits: string[]) => `- required_engine_version: 12
- rule: Anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
${limits.join("")}`;

type Full = {
  id: string;
  max: number;
  active: number;
  across: string;
  count?: string;
  holder?: { run: string | null; url?: string; expires_in_seconds: number };
  retry_after?: { seconds: number; lease: true };
};
type Answer = {
  status: number;
  json: {
    run_limit?: Full | null;
    run_limit_warning?: Full;
    calls_counted?: string[];
    run_stopped?: unknown;
    error?: { message: string };
  };
};
type Place = { run: string; session: string };
type Sent = Record<string, string>;

async function access(token: string, place: Place, sent: Sent = {}) {
  const query = new URLSearchParams({ call: callId(), ...place, ...sent });
  const response = await accessRoute(
    new NextRequest(`${origin}/api/v1/runtime/access?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, json: await response.json() } as Answer;
}

/** A call starting, with the limits its hook says it matches. */
const starts = (token: string, place: Place, call: string, sent: Sent = {}) =>
  access(token, place, { event: "PreToolUse", calls: "heavy", call, ...sent });
/** What the hook says has ended. */
const ends = (token: string, place: Place, ended: string, sent: Sent = {}) =>
  access(token, place, { ended, ...sent });

const at = (run: string): Place => ({ run, session: session() });

async function published(...limits: string[]) {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const other = await createAgent(w, "other");
  await publish(w, POLICY(...(limits.length ? limits : [limit("heavy")])));
  return {
    w,
    token: await issueToken(w, bot),
    second: await issueToken(w, other),
  };
}
/** A person stops a run. */
const stopRun = (w: TestWorkspace, key: string) =>
  admin.query(
    `UPDATE nodrail.runs
     SET stopped_at = now(), stop_reason = 'enough', stopped_by = $2
     WHERE workspace_id = $1 AND key = $3`,
    [w.id, w.owner.userId, key],
  );
const held = async (w: TestWorkspace) =>
  (
    await admin.query(
      `SELECT count(*)::int AS n FROM nodrail.active_calls
       WHERE workspace_id = $1`,
      [w.id],
    )
  )[0].n;

/** Another admission holds the limit, as a stalled transaction would; what frees it. */
async function stuck(w: TestWorkspace, id: string) {
  const other = admin.createQueryRunner();
  await other.startTransaction();
  await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `run-limit:${w.id}:${w.environmentId}:${id}::${sha(`${w.id}\n`)}`,
  ]);
  return async () => {
    await other.rollbackTransaction();
    await other.release();
  };
}
async function timed(asked: Promise<Answer>) {
  const began = performance.now();
  const { status } = await asked;
  return { status, ms: performance.now() - began };
}

describe("a run limit that counts calls", () => {
  test.each(["project", "environment"])(
    "across: %s, a second installation's call is refused until the first ends",
    async (across) => {
      const { w, token, second } = await published(
        limit("heavy", `  across: ${across}\n`),
      );
      const a = at("feat/a");
      const b = at("feat/b");
      const first = await starts(token, a, "claude-code:c1");
      expect(first.json).toMatchObject({
        run_limit: null,
        calls_counted: ["heavy"],
      });
      const refused = await starts(second, b, "claude-code:c2");
      expect(refused.json.run_limit).toMatchObject({
        id: "heavy",
        max: 1,
        active: 1,
        across,
        count: "calls",
        holder: { run: ref(a.run) },
      });
      expect(
        refused.json.run_limit!.holder!.expires_in_seconds,
      ).toBeLessThanOrEqual(600);
      expect(refused.json.calls_counted).toBeUndefined();
      expect(await held(w)).toBe(1);
      await ends(token, a, "call", { call: "claude-code:c1" });
      expect(
        (await starts(second, b, "claude-code:c2")).json.calls_counted,
      ).toEqual(["heavy"]);
    },
  );

  test("a full one says when a place frees at the latest, never past a lease's end", async () => {
    const { w, token, second } = await published(limit("heavy", "", 2));
    const a = at("feat/a");
    await starts(token, a, "claude-code:c1");
    await starts(token, a, "claude-code:c2");
    // The later of the two has the shorter lease left: it frees first.
    await admin.query(
      `UPDATE nodrail.active_calls
       SET lease_expires_at = clock_timestamp() + interval '90 seconds'
       WHERE workspace_id = $1 AND call_digest = $2`,
      [w.id, sha(`claude-code:c2\n${a.session}`)],
    );
    const { run_limit } = (await starts(second, at("feat/b"), "claude-code:c3"))
      .json;
    expect(run_limit!.holder!.expires_in_seconds).toBeGreaterThan(500);
    expect(run_limit!.retry_after).toEqual({
      seconds: expect.any(Number),
      lease: true,
    });
    expect(run_limit!.retry_after!.seconds).toBeLessThanOrEqual(90);
    expect(run_limit!.retry_after!.seconds).toBeGreaterThan(80);
  });

  test("a call that asks again and again while it is full leaves nothing", async () => {
    const { w, token, second } = await published(limit("heavy"));
    const a = at("feat/a");
    const b = at("feat/b");
    await starts(token, a, "claude-code:c1");
    for (let i = 0; i < 4; i++)
      expect(
        (await starts(second, b, "claude-code:c2")).json.run_limit,
      ).toMatchObject({ id: "heavy", active: 1 });
    expect(await held(w)).toBe(1);
    const sessions = await admin.query(
      `SELECT session_ref FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    expect(sessions).toEqual([{ session_ref: a.session }]);
    await ends(token, a, "call", { call: "claude-code:c1" });
    expect(
      (await starts(second, b, "claude-code:c2")).json.calls_counted,
    ).toEqual(["heavy"]);
    expect(await held(w)).toBe(1);
  });

  test("many calls at the same moment never pass the limit", async () => {
    const { w, token, second } = await published(limit("heavy", "", 3));
    for (let round = 0; round < 5; round++) {
      const asked = await Promise.all(
        Array.from({ length: 24 }, (_, i) =>
          starts(i % 2 ? token : second, at(`feat/${i}`), `claude-code:${i}`),
        ),
      );
      const counted = asked.filter(({ json }) => json.calls_counted?.length);
      // Those that waited too long for the lock are told to try again.
      for (const { status, json } of asked)
        if (status === 200 && !json.calls_counted)
          expect(json.run_limit).toMatchObject({ id: "heavy", active: 3 });
      expect(counted.length).toBeLessThanOrEqual(3);
      expect(counted.length).toBeGreaterThan(0);
      expect(await held(w)).toBe(counted.length);
      await admin.query(
        `DELETE FROM nodrail.active_calls WHERE workspace_id = $1`,
        [w.id],
      );
    }
  });

  test("the same call counts once, however often and in how many parts it is asked", async () => {
    const { w, token } = await published(limit("heavy", "", 2));
    const a = at("feat/a");
    const answers = await Promise.all([
      starts(token, a, "copilot:c1#0"),
      starts(token, a, "copilot:c1#1"),
      starts(token, a, "copilot:c1"),
    ]);
    for (const { json } of answers)
      expect(json.calls_counted).toEqual(["heavy"]);
    expect(await held(w)).toBe(1);
    const [before] = await admin.query(
      `SELECT started_at, lease_expires_at FROM nodrail.active_calls
       WHERE workspace_id = $1`,
      [w.id],
    );
    await starts(token, a, "copilot:c1");
    const [after] = await admin.query(
      `SELECT started_at, lease_expires_at FROM nodrail.active_calls
       WHERE workspace_id = $1`,
      [w.id],
    );
    // Asked again, it isn't held for longer.
    expect(after).toEqual(before);
  });

  test("the same id of another session or host is another call", async () => {
    const { w, token } = await published(limit("heavy", "", 5));
    const a = at("feat/a");
    await starts(token, a, "claude-code:c1");
    await starts(token, at("feat/a"), "claude-code:c1");
    await starts(token, a, "codex:c1");
    expect(await held(w)).toBe(3);
  });

  test("a call that matches nothing is never counted, nor blocked by a full limit", async () => {
    const { w, token, second } = await published();
    await starts(token, at("feat/a"), "claude-code:c1");
    const other = await starts(second, at("feat/b"), "claude-code:c2", {
      calls: "",
    });
    expect(other.json).toMatchObject({ run_limit: null, calls_counted: [] });
    expect(await held(w)).toBe(1);
  });

  test("a hook that doesn't say what its call matches is refused, and told to update", async () => {
    const { w, token } = await published();
    const silent = await access(token, at("feat/a"), { event: "PreToolUse" });
    expect(silent.status).toBe(409);
    expect(silent.json.error).toMatchObject({ code: "RULE_CHANGED" });
    expect(silent.json.error!.message).toContain("Update the Nodrail hook");
    const made = await starts(token, at("feat/a"), "claude-code:c1", {
      calls: "heavy,made-up",
    });
    expect(made.status).toBe(409);
    expect(await held(w)).toBe(0);
    // Its other events are never refused.
    for (const event of ["SessionStart", "Stop", "SessionEnd"])
      expect((await access(token, at("feat/a"), { event })).status).toBe(200);
  });

  test("a stopped run's call and a paused agent's take no place", async () => {
    const { w, token } = await published();
    const a = at("feat/a");
    await dispatch(token, "dev", { key: a.run });
    await stopRun(w, a.run);
    const stopped = await starts(token, a, "claude-code:c1");
    expect(stopped.json.run_stopped).not.toBeNull();
    expect(stopped.json.calls_counted).toBeUndefined();
    expect(await held(w)).toBe(0);
    await withWorkspace(w.owner, w.id, (context) => pauseAgent(context, "bot"));
    const paused = await starts(token, at("feat/b"), "claude-code:c2");
    expect(paused.json).toMatchObject({ paused: true });
    expect(await held(w)).toBe(0);
  });

  test("a call that can't be counted in time is told to retry, not that the server is down", async () => {
    const { w, token } = await published(
      limit("heavy"),
      `- run_limit: Sessions
  id: sessions
  max_active_runs: 9
  across: environment
`,
    );
    const other = admin.createQueryRunner();
    // Another admission holds the limit, as its own transaction would.
    const hold = (id: string) =>
      other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `run-limit:${w.id}:${w.environmentId}:${id}::${sha(`${w.id}\n`)}`,
      ]);
    await other.startTransaction();
    try {
      await hold("heavy");
      const busy = await starts(token, at("feat/a"), "claude-code:c1");
      // Not a 5xx, which a hook takes for an outage.
      expect(busy.status).toBe(409);
      expect(busy.json.error).toMatchObject({ code: "LIMIT_BUSY" });
      expect(busy.json.error!.message).toContain("Retry");
      // Other limits answer as they did.
      await hold("sessions");
      const uncounted = await starts(token, at("feat/b"), "claude-code:c2", {
        calls: "",
      });
      expect(uncounted.status).toBe(503);
    } finally {
      await other.rollbackTransaction();
      await other.release();
    }
    expect(await held(w)).toBe(0);
  });

  test("calls behind a stuck limit hold up no other request, and each is answered in time", async () => {
    const { w, token, second } = await published(limit("heavy", "", 99));
    const other = admin.createQueryRunner();
    await other.startTransaction();
    await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `run-limit:${w.id}:${w.environmentId}:heavy::${sha(`${w.id}\n`)}`,
    ]);
    try {
      // More than the process has database connections.
      const calls = Array.from({ length: 24 }, (_, i) =>
        timed(starts(token, at(`feat/${i}`), `claude-code:c${i}`)),
      );
      await new Promise((done) => setTimeout(done, 400));
      const unmatched = await timed(
        starts(second, at("feat/ls"), "claude-code:ls", { calls: "" }),
      );
      expect(unmatched.status).toBe(200);
      expect(unmatched.ms).toBeLessThan(600);
      for (const { status, ms } of await Promise.all(calls)) {
        expect(status).toBe(409);
        // A hook gives its check 3 s.
        expect(ms).toBeLessThan(2_900);
      }
    } finally {
      await other.rollbackTransaction();
      await other.release();
    }
  });

  test("a new session's parallel calls behind a stuck limit are each answered in the time one has, and leave nothing", async () => {
    const { w, token } = await published(limit("heavy", "", 99));
    const free = await stuck(w, "heavy");
    const a = at("feat/a");
    try {
      // Each waits for a turn, the session's notes and the lock.
      const calls = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          timed(starts(token, a, `claude-code:c${i}`)),
        ),
      );
      for (const { status, ms } of calls) {
        expect(status).toBe(409);
        // The hook gives its check 3 s, the network's part included.
        expect(ms).toBeLessThan(2_500);
      }
    } finally {
      await free();
    }
    // Those still at work then keep nothing: their hooks were told no.
    await new Promise((done) => setTimeout(done, 500));
    expect(await held(w)).toBe(0);
    expect(
      (await starts(token, a, "claude-code:after")).json.calls_counted,
    ).toEqual(["heavy"]);
  });

  test("is answered in its time though no connection is free, and takes no place later", async () => {
    const { w, token } = await published(limit("heavy", "", 99));
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
    // Every connection this process has, for longer than a call has.
    const taken = Array.from({ length: 10 }, () =>
      transaction({}, () => pause(3_000)),
    );
    await pause(200);
    const { status, ms } = await timed(
      starts(token, at("feat/a"), "claude-code:c1"),
    );
    expect(status).toBe(409);
    expect(ms).toBeLessThan(2_500);
    await Promise.all(taken);
    await pause(300);
    expect(await held(w)).toBe(0);
  });

  test("one stuck limit leaves turns for another's calls", async () => {
    const one = await published(limit("heavy", "", 99));
    const other = await published(limit("heavy", "", 99));
    const free = await stuck(one.w, "heavy");
    try {
      const calls = Array.from({ length: 12 }, (_, i) =>
        starts(one.token, at(`feat/${i}`), `claude-code:c${i}`),
      );
      await new Promise((done) => setTimeout(done, 400));
      // The same id in another workspace is another limit.
      const there = await timed(
        starts(other.token, at("feat/b"), "claude-code:b1"),
      );
      expect(there.status).toBe(200);
      expect(there.ms).toBeLessThan(600);
      await Promise.all(calls);
    } finally {
      await free();
    }
  });

  test("a turn that ends passes to the next in line", async () => {
    const { w, token } = await published(limit("heavy", "", 99));
    const calls = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        starts(token, at(`feat/${i}`), `claude-code:c${i}`),
      ),
    );
    expect(calls.map(({ status }) => status)).toEqual(Array(20).fill(200));
    expect(await held(w)).toBe(20);
  });

  test("waits out other calls that hold the limit for a moment", async () => {
    const { w, token } = await published(limit("heavy", "", 5));
    const other = admin.createQueryRunner();
    await other.startTransaction();
    await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `run-limit:${w.id}:${w.environmentId}:heavy::${sha(`${w.id}\n`)}`,
    ]);
    const asked = starts(token, at("feat/a"), "claude-code:c1");
    await new Promise((done) => setTimeout(done, 600));
    await other.commitTransaction();
    await other.release();
    expect((await asked).json.calls_counted).toEqual(["heavy"]);
  });

  test.each(["project", "environment"])(
    "across: %s, counts and takes its place in one statement under the limit's lock",
    async (across) => {
      const { w, token } = await published(
        limit("heavy", `  across: ${across}\n`, 5),
      );
      const ran: string[] = [];
      const spy = vi.spyOn(pg.Client.prototype, "query");
      await starts(token, at("feat/a"), "claude-code:c1");
      for (const [query] of spy.mock.calls as unknown as [unknown][])
        if (typeof query === "string") ran.push(query);
      spy.mockRestore();
      const locked = ran.findIndex((query) => /advisory_xact_lock/.test(query));
      expect(locked).toBeGreaterThan(0);
      // Each takes a trip to the database while every other call waits.
      expect(ran.slice(locked + 1)).toEqual([
        expect.stringContaining("INSERT INTO nodrail.active_calls"),
        "COMMIT",
      ]);
      expect(await held(w)).toBe(1);
    },
  );

  test.each(["0 seconds", "40 seconds"])(
    "a session's calls don't queue on its own note, made %s ago",
    async (ago) => {
      const { w, token } = await published(limit("heavy", "", 5));
      const a = at("feat/a");
      await starts(token, a, "claude-code:c1");
      await admin.query(
        `UPDATE nodrail.run_sessions
         SET first_seen_at = first_seen_at - $2::interval,
             last_seen_at = last_seen_at - $2::interval
         WHERE workspace_id = $1`,
        [w.id, ago],
      );
      const other = admin.createQueryRunner();
      await other.startTransaction();
      try {
        // As another call of the session does until it is answered.
        await other.query(
          "SELECT 1 FROM nodrail.run_sessions WHERE workspace_id = $1 FOR UPDATE",
          [w.id],
        );
        expect(
          (await starts(token, a, "claude-code:c2")).json.calls_counted,
        ).toEqual(["heavy"]);
      } finally {
        await other.rollbackTransaction();
        await other.release();
      }
    },
  );

  test("one that loses the last place while it waits leaves nothing behind", async () => {
    const { w, token, second } = await published();
    const a = at("feat/a");
    const b = at("feat/b");
    await starts(token, a, "claude-code:c1");
    const [{ row }] = await admin
      .query(
        `DELETE FROM nodrail.active_calls c WHERE workspace_id = $1
       RETURNING to_jsonb(c) AS row`,
        [w.id],
      )
      .then(([rows]) => rows as { row: object }[]);
    const other = admin.createQueryRunner();
    await other.startTransaction();
    await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `run-limit:${w.id}:${w.environmentId}:heavy::${sha(`${w.id}\n`)}`,
    ]);
    const asked = starts(second, b, "claude-code:c2");
    await new Promise((done) => setTimeout(done, 400));
    await other.query(
      `INSERT INTO nodrail.active_calls
       SELECT * FROM jsonb_populate_record(NULL::nodrail.active_calls, $1)`,
      [row],
    );
    await other.commitTransaction();
    await other.release();
    const refused = await asked;
    expect(refused.json.run_limit).toMatchObject({
      id: "heavy",
      active: 1,
      holder: { run: ref(a.run) },
      retry_after: { seconds: expect.any(Number), lease: true },
    });
    expect(refused.json.calls_counted).toBeUndefined();
    expect(await held(w)).toBe(1);
    const sessions = await admin.query(
      `SELECT session_ref FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    expect(sessions).toEqual([{ session_ref: a.session }]);
  });

  test("a run on the default branch is named by its page in the console", async () => {
    const { w, token, second } = await published();
    const a = at("session:5f0e");
    await starts(token, a, "claude-code:c1");
    const refusal = async (call: string) =>
      (await starts(second, at("feat/b"), call)).json.run_limit!.holder!;
    // Not recorded yet: it has no page.
    expect(await refusal("claude-code:c2")).not.toHaveProperty("url");
    await dispatch(token, "dev", { key: a.run });
    const [run] = await admin.query(
      `SELECT r.id, w.slug AS workspace, e.slug AS environment
       FROM nodrail.runs r
       JOIN nodrail.workspaces w ON w.id = r.workspace_id
       JOIN nodrail.environments e ON e.id = r.environment_id
       WHERE r.workspace_id = $1`,
      [w.id],
    );
    const holder = await refusal("claude-code:c3");
    expect(holder).toMatchObject({
      run: ref(a.run),
      url: `${origin}/app/${run.workspace}/${run.environment}/activity/runs/${run.id}`,
    });
    expect(JSON.stringify(holder)).not.toContain("5f0e");
  });

  test("takes none of several limits when one is full", async () => {
    const { w, token, second } = await published(
      limit("a-wide", "", 5),
      limit("heavy"),
    );
    await starts(token, at("feat/a"), "claude-code:c1");
    const refused = await starts(second, at("feat/b"), "claude-code:c2", {
      calls: "a-wide,heavy",
    });
    expect(refused.json.run_limit).toMatchObject({ id: "heavy" });
    expect(await held(w)).toBe(1);
    expect(
      (
        await starts(second, at("feat/b"), "claude-code:c3", {
          calls: "a-wide",
        })
      ).json.calls_counted,
    ).toEqual(["a-wide"]);
  });

  test("mode: warn lets the call in, counted, and says it is full", async () => {
    const { w, token } = await published(limit("heavy", "  mode: warn\n"));
    await starts(token, at("feat/a"), "claude-code:c1");
    const warned = await starts(token, at("feat/b"), "claude-code:c2");
    expect(warned.json).toMatchObject({
      run_limit: null,
      run_limit_warning: { id: "heavy", active: 1 },
      calls_counted: ["heavy"],
    });
    expect(await held(w)).toBe(2);
  });

  test("a limit across a machine is its hooks' to count, not the server's", async () => {
    const { w, token } = await published(
      limit("heavy"),
      `- run_limit: Sessions here
  id: here
  max_active_runs: 1
  count: sessions
  across: machine
`,
    );
    for (const run of ["feat/a", "feat/b"])
      expect(
        (await starts(token, at(run), callId(), { calls: "" })).json.run_limit,
      ).toBeNull();
    const named = await starts(token, at("feat/c"), callId(), {
      calls: "here",
    });
    expect(named.status).toBe(409);
    expect(await held(w)).toBe(0);
  });
});

describe("a counted call's place", () => {
  /** A main agent's call and a subagent's, of one session, and another session's. */
  async function three() {
    const world = await published(limit("heavy", "", 10));
    const { token } = world;
    const a = at("feat/a");
    const b = at("feat/a");
    const subagent = ref("agent-1");
    await starts(token, a, "claude-code:main");
    await starts(token, a, "claude-code:sub", { subagent });
    await starts(token, b, "claude-code:main");
    expect(await held(world.w)).toBe(3);
    return { ...world, a, b, subagent };
  }
  const left = async (w: TestWorkspace) =>
    (
      await admin.query(
        `SELECT session_ref, subagent_ref FROM nodrail.active_calls
         WHERE workspace_id = $1`,
        [w.id],
      )
    ).map((row: { session_ref: string; subagent_ref: string | null }) => [
      row.session_ref,
      row.subagent_ref,
    ]);

  test("a turn's end gives back the main agent's calls of its session alone", async () => {
    const { w, token, a, b, subagent } = await three();
    await ends(token, a, "turn", { event: "Stop" });
    expect(await left(w)).toEqual(
      expect.arrayContaining([
        [a.session, subagent],
        [b.session, null],
      ]),
    );
    expect(await held(w)).toBe(2);
  });

  test("a subagent's stop gives back its calls alone", async () => {
    const { w, token, a, b, subagent } = await three();
    await ends(token, a, "subagent", { subagent: ref("agent-2") });
    expect(await held(w)).toBe(3);
    // Without saying which subagent, nothing ends.
    await ends(token, a, "subagent");
    expect(await held(w)).toBe(3);
    await ends(token, a, "subagent", { subagent });
    expect(await left(w)).toEqual(
      expect.arrayContaining([
        [a.session, null],
        [b.session, null],
      ]),
    );
    expect(await held(w)).toBe(2);
  });

  test("a session's end gives back all it holds, said or not", async () => {
    const { w, token, a, b } = await three();
    await access(token, a, { event: "SessionEnd" });
    expect(await left(w)).toEqual([[b.session, null]]);
  });

  test("a turn's end, a prompt or a resume the hook doesn't say ends calls frees none", async () => {
    const { w, token, a } = await three();
    for (const sent of [
      { event: "Stop" },
      { event: "UserPromptSubmit" },
      { event: "SessionStart", resume: "1" },
    ] as Sent[])
      await access(token, a, sent);
    expect(await held(w)).toBe(3);
  });

  test("stopping a run frees its place; resumed, its call that still runs counts again", async () => {
    const { w, token, second } = await published();
    const a = at("feat/a");
    const b = at("feat/b");
    await dispatch(token, "dev", { key: a.run });
    await starts(token, a, "claude-code:c1");
    await stopRun(w, a.run);
    expect(
      (await starts(second, b, "claude-code:c2")).json.calls_counted,
    ).toEqual(["heavy"]);
    await admin.query(
      `UPDATE nodrail.runs
       SET stopped_at = NULL, stop_reason = NULL, stopped_by = NULL
       WHERE workspace_id = $1`,
      [w.id],
    );
    // Both commands run, and both count: no third gets in until both ended.
    const c = at("feat/c");
    const full = async () =>
      (await starts(second, c, "claude-code:c3")).json.run_limit;
    expect(await full()).toMatchObject({ active: 2, max: 1 });
    await ends(second, b, "call", { call: "claude-code:c2" });
    expect(await full()).toMatchObject({ active: 1 });
    await ends(token, a, "call", { call: "claude-code:c1" });
    expect(await full()).toBeNull();
    expect(await held(w)).toBe(1);
  });

  test("a host past its calls a minute can still give a place back", async () => {
    const { w, token } = await published();
    const a = at("feat/a");
    await starts(token, a, "claude-code:c1");
    const spent = (calls: number) =>
      admin.query(
        `UPDATE nodrail.runtime_rate_windows
         SET calls = $2, window_start = date_trunc('minute', clock_timestamp())
         WHERE workspace_id = $1`,
        [w.id, calls],
      );
    await spent(RUNTIME_CALLS_PER_MINUTE);
    expect((await starts(token, a, "claude-code:c2")).status).toBe(429);
    // Nor does saying something ended let a call start.
    expect(
      (await starts(token, a, "claude-code:c2", { ended: "call" })).status,
    ).toBe(429);
    const given = await ends(token, a, "call", { call: "claude-code:c1" });
    expect(given.status).toBe(200);
    expect(await held(w)).toBe(0);
    await spent(2 * RUNTIME_CALLS_PER_MINUTE);
    expect(
      (await ends(token, a, "call", { call: "claude-code:c1" })).status,
    ).toBe(429);
  });

  test("no other session, installation or workspace can give it back", async () => {
    const { w, token, second } = await published();
    const a = at("feat/a");
    await starts(token, a, "claude-code:c1");
    const other = await published();
    for (const ended of ["call", "turn", "session"]) {
      const sent = { call: "claude-code:c1" };
      await ends(token, at("feat/a"), ended, sent);
      await ends(second, a, ended, sent);
      await ends(other.token, a, ended, sent);
    }
    expect(await held(w)).toBe(1);
  });

  test("holds through its session's silence, then ends with its lease", async () => {
    const { w, token, second } = await published();
    const a = at("feat/a");
    await starts(token, a, "claude-code:c1");
    const age = (minutes: number) =>
      admin.query(
        `UPDATE nodrail.active_calls
         SET started_at = started_at - make_interval(mins => $2),
             lease_expires_at = lease_expires_at - make_interval(mins => $2)
         WHERE workspace_id = $1`,
        [w.id, minutes],
      );
    await age(9);
    // Signs of life don't renew it: only ten minutes are promised.
    await access(token, a, { event: "Notification" });
    expect(
      (await starts(second, at("feat/b"), "claude-code:c2")).json.run_limit,
    ).toMatchObject({ active: 1 });
    await age(2);
    expect(
      (await starts(second, at("feat/b"), "claude-code:c2")).json.calls_counted,
    ).toEqual(["heavy"]);
    expect((await sweepCoordination()).coordination.calls).toBeGreaterThan(0);
    expect(await held(w)).toBe(1);
  });

  test("a call asked again past its lease takes a place anew, or is refused", async () => {
    const { w, token, second } = await published();
    const a = at("feat/a");
    const expire = () =>
      admin.query(
        `UPDATE nodrail.active_calls
         SET started_at = started_at - interval '11 minutes',
             lease_expires_at = clock_timestamp() - interval '1 second'
         WHERE workspace_id = $1`,
        [w.id],
      );
    await starts(token, a, "claude-code:c1");
    await expire();
    expect(
      (await starts(token, a, "claude-code:c1")).json.calls_counted,
    ).toEqual(["heavy"]);
    const [row] = await admin.query(
      `SELECT lease_expires_at > clock_timestamp() AS live
       FROM nodrail.active_calls WHERE workspace_id = $1`,
      [w.id],
    );
    expect(row.live).toBe(true);
    await expire();
    await starts(second, at("feat/b"), "claude-code:c2");
    expect(
      (await starts(token, a, "claude-code:c1")).json.run_limit,
    ).toMatchObject({ id: "heavy", active: 1 });
  });

  test.each(["before", "after"])(
    "a stopped run's calls aren't counted, its run recorded %s the call",
    async (recorded) => {
      const { w, token, second } = await published();
      const a = at("feat/a");
      const record = () => dispatch(token, "dev", { key: a.run });
      if (recorded === "before") await record();
      await starts(token, a, "claude-code:c1");
      if (recorded === "after") await record();
      await admin.query(
        `UPDATE nodrail.runs SET stopped_at = now(), stop_reason = 'duplicate',
           stopped_by = $2
         WHERE workspace_id = $1 AND key = 'feat/a'`,
        [w.id, w.owner.userId],
      );
      expect(
        (await starts(second, at("feat/b"), "claude-code:c2")).json
          .calls_counted,
      ).toEqual(["heavy"]);
    },
  );

  test("keeps digests and references, never what the call ran", async () => {
    const { w, token } = await published();
    const a = at("feat/a");
    await starts(token, a, "claude-code:c1");
    const [row] = await admin.query(
      `SELECT * FROM nodrail.active_calls WHERE workspace_id = $1`,
      [w.id],
    );
    expect(row).toMatchObject({
      limit_id: "heavy",
      call_digest: sha(`claude-code:c1\n${a.session}`),
      session_ref: a.session,
      run_ref: ref(a.run),
      subagent_ref: null,
    });
    expect(JSON.stringify(row)).not.toContain("pnpm test");
  });
});
