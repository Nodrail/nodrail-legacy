import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination.ts";
import { hookCommand } from "../src/hook-command.ts";
import { stopInLedger } from "../src/run-stop.ts";
import { readRuns } from "../src/ledger.ts";
import { stepQuery } from "../src/step-query.ts";
import { queryRuns } from "../src/step-reducer.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";
import { queued } from "./support/queue.ts";

// Run limits and path locks at the hook: what a connected hook asks the
// control plane (digests and ids only) and how it answers the host; and
// what a hook without a control plane does with a policy that has them.

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

afterEach(() => vi.unstubAllGlobals());

const policyFor = (root: string, extra = "") => `- required_engine_version: 6
- rule: The frozen migration stays as it is
  id: frozen
  tool: files
  operation: file.edit
  resource: { kind: file, match: exact, value: ${JSON.stringify(join(root, "db", "migrations", "frozen.sql"))} }
  effect: deny
- rule: Edit files
  id: edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["db/migrations/**"]
${extra}`;

const RUN_LIMIT = `- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project
`;

type Reply = (url: URL, body: unknown) => Response | undefined;

/** The access check's answer, with these fields changed. */
const accessAnswer = (fields: object = {}) =>
  Response.json({
    agent: "host-test",
    paused: false,
    workspace: "example",
    environment: "dev",
    project_id: null,
    run_limit: null,
    ...fields,
  });

/** Answers the requests to one endpoint, and leaves the rest as they were. */
const answering =
  (endpoint: string, answer: (url: URL) => Response | undefined): Reply =>
  (url) =>
    url.pathname.endsWith(endpoint) ? answer(url) : undefined;

/** The touches answer when another run holds the migrations lock. */
const heldBy = (holder_run: string | null) =>
  answering("/touches", () =>
    Response.json({
      locks: [{ id: "migrations", state: "held", holder_run }],
    }),
  );

/** A full run limit, as the access check answers it. */
const fullLimit = (across: string, fields: object = {}) =>
  accessAnswer({
    ...fields,
    run_limit: { id: "two-runs", max: 2, active: 2, across },
  });

function setup(
  options: { mode?: "on" | "watch"; extra?: string; reply?: Reply } = {},
) {
  // The disk's own spelling (no 8.3 short names on Windows), as the engine sees it.
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-coord-")),
  );
  const restoreHome = homeAt(root);
  onTestFinished(() => {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });
  spawnSync("git", ["init", "-q"], { cwd: root });
  const policy = policyFor(root, options.extra);
  const policyDigest = sha(policy);
  const file = writeHookConnection(root, policy, options.mode);
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, policy);
  const compiled = compilePolicies([{ name: "rules.yaml", text: policy }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  writeFileSync(join(root, "detached-sender.test.mjs"), "");

  const sent: { path: string; query: URLSearchParams; body: unknown }[] = [];
  const send = vi.fn(async (raw: string, init: RequestInit = {}) => {
    const url = new URL(raw);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ path: url.pathname, query: url.searchParams, body });
    const custom = options.reply?.(url, body);
    if (custom) return custom;
    if (url.pathname.endsWith("/runtime/policy"))
      return Response.json({ source: { text: policy, digest: policyDigest } });
    if (url.pathname.endsWith("/runtime/access")) return accessAnswer();
    if (url.pathname.endsWith("/runtime/touches"))
      return Response.json({
        locks: (body as { locks: string[] }).locks.map((id) => ({
          id,
          state: "granted",
          holder_run: null,
        })),
      });
    return Response.json({ results: [] });
  });
  vi.stubGlobal("fetch", send);
  const env = {
    NODRAIL_LEDGER: join(root, "runs"),
    NODRAIL_RUN: "acme/app/feat-a",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
  };
  const run = async (
    input: Record<string, unknown>,
    at: { env?: Record<string, string>; now?: Date } = {},
  ) => {
    let stdout = "";
    let stderr = "";
    const code = await hookCommand(
      {
        values: options.mode ? { connect: file } : { report: file },
        now: at.now ?? new Date(),
        paths: [rules],
      },
      {
        env: { ...env, ...at.env },
        self: [join(root, "detached-sender.test.mjs")],
        cwd: root,
        readStdin: async () =>
          JSON.stringify({ session_id: "session-1", cwd: root, ...input }),
        write: (text) => {
          stdout += text;
        },
        writeError: (text) => {
          stderr += text;
        },
      },
      async () => ({ document: compiled.document, policyDigest }),
    );
    return { code, stdout, stderr };
  };
  const edit = (
    path: string,
    id = "t1",
    at: Parameters<typeof run>[1] & { session?: string } = {},
  ) =>
    run(
      {
        hook_event_name: "PreToolUse",
        tool_use_id: id,
        tool_name: "Edit",
        tool_input: {
          file_path: join(root, path),
          old_string: "a",
          new_string: "private content",
        },
        ...(at.session ? { session_id: at.session } : {}),
      },
      at,
    );
  return { root, run, edit, sent, send };
}

const reason = (stdout: string) =>
  stdout
    ? (
        JSON.parse(stdout) as {
          hookSpecificOutput: { permissionDecisionReason?: string };
        }
      ).hookSpecificOutput.permissionDecisionReason
    : undefined;

describe("a connected hook", () => {
  test("reports a change's path digests with its run and session, and takes the lock it matched", async () => {
    const { edit, sent, root } = setup({ mode: "on" });
    const answer = await edit("db/migrations/1.sql");
    expect(answer).toMatchObject({ code: 0, stdout: "" });
    const access = sent.find(({ path }) => path.endsWith("/runtime/access"))!;
    expect(access.query.get("run")).toBe("acme/app/feat-a");
    expect(access.query.get("session")).toBe(sha("session-1").slice(0, 32));
    expect(access.query.get("event")).toBe("PreToolUse");
    // Only a call that starts a subagent says so: limits that count dispatches count no other.
    expect(access.query.has("dispatch")).toBe(false);
    const touches = sent.find(({ path }) => path.endsWith("/runtime/touches"))!;
    expect(touches.body).toEqual({
      run: "acme/app/feat-a",
      session: sha("session-1").slice(0, 32),
      paths: [sha("db/migrations/1.sql")],
      locks: ["migrations"],
      // A repository with no remote is named by its git folder's digest.
      repository: sha(`local:${join(root, ".git")}`),
    });
    // Only digests and ids leave: no path and no content.
    expect(JSON.stringify(touches.body)).not.toMatch(/migrations\/|private/);
  });

  test("a dispatch a limit counts is sent with its brief field's digest, and its end gives it back", async () => {
    const { run, sent } = setup({
      mode: "on",
      extra: `- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One task per customer
  id: per-customer
  max_active_runs: 1
  per: brief.customer_ref
`,
    });
    const agent = {
      tool_use_id: "a1",
      tool_name: "Agent",
      tool_input: {
        subagent_type: "worker",
        prompt: "Go.\n\n```nodrail-brief\ncustomer_ref: globex-7\n```",
      },
    };
    await run({ hook_event_name: "PreToolUse", ...agent });
    await run({ hook_event_name: "PreToolUse", tool_name: "Bash" });
    await run({ hook_event_name: "PostToolUse", ...agent });
    await run({ hook_event_name: "Stop", agent_id: "sub-1" });
    const access = sent
      .filter(({ path }) => path.endsWith("/runtime/access"))
      .map(({ query }) => query);
    // Only the dispatch is marked; the brief value never leaves, its digest does.
    expect(access.map((query) => query.get("dispatch"))).toEqual([
      "1",
      null,
      null,
      null,
      null,
    ]);
    expect(access[0]!.get("brief.customer_ref")).toBe(sha("globex-7"));
    expect(access.some((query) => query.toString().includes("globex"))).toBe(
      false,
    );
    // No rule here allows it, so the hook denies it and gives its place back
    // at once, naming the same call; its outcome does too, and a subagent's
    // Stop ends no turn.
    expect(access.map((query) => query.get("event"))).toEqual([
      "PreToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "PostToolUse",
      null,
    ]);
    expect(access[1]!.get("call")).toBe(access[0]!.get("call"));
    expect(access[3]!.get("call")).toBe(access[0]!.get("call"));
  });

  test("a resumed session and the next prompt tell the control plane its dispatches are over", async () => {
    const { run, sent } = setup({ mode: "on" });
    await run({ hook_event_name: "SessionStart", source: "resume" });
    await run({ hook_event_name: "SessionStart", source: "compact" });
    await run({ hook_event_name: "UserPromptSubmit", prompt: "go on" });
    const access = sent
      .filter(({ path }) => path.endsWith("/runtime/access"))
      .map(({ query }) => [query.get("event"), query.get("resume")]);
    expect(access).toEqual([
      ["SessionStart", "1"],
      ["SessionStart", null],
      ["UserPromptSubmit", null],
    ]);
  });

  test("a change that never ran gives back its touches and the lock it took", async () => {
    let fresh = true;
    const { edit, run, sent, root } = setup({
      mode: "on",
      reply: answering("/runtime/touches", () =>
        Response.json({
          locks: [
            {
              id: "migrations",
              state: "granted",
              holder_run: null,
              ...(fresh ? { fresh: true } : {}),
            },
          ],
        }),
      ),
    });
    const releases = () =>
      sent
        .filter(({ path }) => path.endsWith("/runtime/touches/release"))
        .map(({ body }) => body as { paths: string[]; locks: string[] });
    const outcome = (hook_event_name: string, tool_use_id: string) =>
      run({
        hook_event_name,
        tool_use_id,
        tool_name: "Edit",
        tool_input: { file_path: join(root, "db/migrations/1.sql") },
      });
    const touched = [sha("db/migrations/1.sql")];
    // It ran: what it told stands.
    expect((await edit("db/migrations/1.sql", "ran")).stdout).toBe("");
    await outcome("PostToolUse", "ran");
    await run({ hook_event_name: "Stop" });
    expect(releases()).toEqual([]);
    // It failed: given back at once.
    await edit("db/migrations/1.sql", "failed");
    await outcome("PostToolUseFailure", "failed");
    expect(releases()).toMatchObject([
      { paths: touched, locks: ["migrations"], run: "acme/app/feat-a" },
    ]);
    // The host never ran it (its own permissions refused it): no outcome
    // comes, so the end of the turn gives it back.
    await edit("db/migrations/1.sql", "refused");
    await run({ hook_event_name: "Stop" });
    expect(releases()).toHaveLength(2);
    expect(releases()[1]).toMatchObject({
      paths: touched,
      locks: ["migrations"],
    });
    // A lock the run held already isn't the call's to give back.
    fresh = false;
    await edit("db/migrations/1.sql", "renewed");
    await outcome("PostToolUseFailure", "renewed");
    expect(releases()[2]).toMatchObject({ paths: touched, locks: [] });
    // Only digests and ids leave.
    expect(JSON.stringify(releases())).not.toMatch(/migrations\/|private/);
  });

  test("a lock another run holds denies the change and names the holder", async () => {
    const { edit } = setup({
      mode: "on",
      reply: heldBy("acme/app/feat-b"),
    });
    const answer = await edit("db/migrations/1.sql");
    expect(reason(answer.stdout)).toBe(
      "Nodrail: path lock migrations is held by run acme/app/feat-b. Work on other files until that run ends, then retry.",
    );
  });

  test("the rules' own deny comes first, before a held lock", async () => {
    const { edit } = setup({
      mode: "on",
      reply: heldBy(null),
    });
    const answer = await edit("db/migrations/frozen.sql");
    expect(reason(answer.stdout)).toContain("rule frozen denies");
    expect(reason(answer.stdout)).not.toContain("path lock");
  });

  test("a change the rules deny tells nothing and takes no lock", async () => {
    const { edit, sent } = setup({ mode: "on" });
    const answer = await edit("db/migrations/frozen.sql");
    expect(reason(answer.stdout)).toContain("rule frozen denies");
    expect(sent.some(({ path }) => path.endsWith("/touches"))).toBe(false);
  });

  test("a change a budget denies takes no lock either", async () => {
    const { edit, sent } = setup({
      mode: "on",
      extra: `- budget: One edit a run
  id: one-edit
  per: run
  tool_calls: 1
  otherwise: deny
`,
    });
    expect((await edit("db/migrations/1.sql")).stdout).toBe("");
    const denied = await edit("db/migrations/2.sql", "t2");
    expect(reason(denied.stdout)).toContain("one-edit");
    expect(
      sent
        .filter(({ path }) => path.endsWith("/touches"))
        .map(({ body }) => (body as { paths: string[] }).paths),
    ).toEqual([[sha("db/migrations/1.sql")]]);
  });

  test("with locks to ask for, no answer denies; without, overlaps are only reported", async () => {
    const { edit, sent } = setup({
      mode: "on",
      reply: answering("/touches", () => new Response("down", { status: 503 })),
    });
    expect(reason((await edit("db/migrations/1.sql")).stdout)).toBe(
      "Nodrail: the control plane could not confirm this run's path locks, so this change is blocked. Restore connectivity, then retry.",
    );
    expect(await edit("src/app.ts", "t2")).toMatchObject({ stdout: "" });
    expect(
      sent.filter(({ path }) => path.endsWith("/touches")).at(-1)?.body,
    ).toMatchObject({ paths: [sha("src/app.ts")], locks: [] });
  });

  test("a call that changes no file sends no touches", async () => {
    const { run, sent } = setup({ mode: "on" });
    await run({
      hook_event_name: "PreToolUse",
      tool_use_id: "r1",
      tool_name: "Read",
      tool_input: { file_path: "/etc/hosts" },
    });
    expect(sent.some(({ path }) => path.endsWith("/touches"))).toBe(false);
  });

  test("a full run limit denies the call with its reason", async () => {
    const { edit } = setup({
      mode: "on",
      extra: RUN_LIMIT,
      // A full limit is said ahead of a pause.
      reply: answering("/access", () =>
        fullLimit("project", {
          paused: true,
          reason: "Access for host-test is paused.",
        }),
      ),
    });
    expect(reason((await edit("src/app.ts")).stdout)).toBe(
      "Nodrail: run limit two-runs: 2 of 2 runs are active in project. Wait for one to finish or end an idle session, then retry.",
    );
  });

  test("SessionStart and SessionEnd are heartbeats; a full limit is told at the start", async () => {
    const { run, sent } = setup({
      mode: "on",
      extra: RUN_LIMIT,
      reply: answering("/access", (url) =>
        url.searchParams.get("event") === "SessionStart"
          ? fullLimit("environment")
          : undefined,
      ),
    });
    const start = await run({
      hook_event_name: "SessionStart",
      source: "startup",
    });
    expect(start.code).toBe(0);
    expect(JSON.parse(start.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          "Nodrail: run limit two-runs: 2 of 2 runs are active in environment. Wait for one to finish or end an idle session, then retry.",
      },
    });
    const end = await run({ hook_event_name: "SessionEnd", reason: "exit" });
    expect(end).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(
      sent
        .filter(({ path }) => path.endsWith("/access"))
        .map(({ query }) => query.get("event")),
    ).toEqual(["SessionStart", "SessionEnd"]);
  });

  test("a prompt, a notice and a stop are heartbeats, answered quietly; so is a subagent's start", async () => {
    const { run, sent } = setup({ mode: "on", extra: RUN_LIMIT });
    for (const hook_event_name of ["UserPromptSubmit", "Notification", "Stop"])
      expect(await run({ hook_event_name, prompt: "secret words" })).toEqual({
        code: 0,
        stdout: "",
        stderr: "",
      });
    await run({
      hook_event_name: "SubagentStart",
      agent_id: "a1",
      agent_type: "reviewer",
    });
    const beats = sent.filter(({ path }) => path.endsWith("/access"));
    expect(beats.map(({ query }) => query.get("event"))).toEqual([
      "UserPromptSubmit",
      "Notification",
      "Stop",
      "SubagentStart",
    ]);
    for (const { query } of beats) {
      expect(query.get("run")).toBe("acme/app/feat-a");
      expect(query.get("session")).toBe(sha("session-1").slice(0, 32));
    }
    // A heartbeat carries no prompt.
    expect(JSON.stringify(beats.map(({ query }) => [...query]))).not.toContain(
      "secret",
    );
  });

  test("a heartbeat that fails never blocks a prompt or a stop", async () => {
    const { run } = setup({
      mode: "on",
      // Neither the policy nor the access check answers.
      reply: (url) =>
        /\/runtime\/(access|policy)$/.test(url.pathname)
          ? new Response("down", { status: 503 })
          : undefined,
    });
    for (const hook_event_name of ["UserPromptSubmit", "Notification", "Stop"])
      expect(await run({ hook_event_name })).toMatchObject({
        code: 0,
        stdout: "",
      });
  });

  test("with a run limit, a call whose run can't be told is denied without asking", async () => {
    const { run, sent } = setup({ mode: "on", extra: RUN_LIMIT });
    const answer = await run({
      session_id: "",
      hook_event_name: "PreToolUse",
      tool_use_id: "b1",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    expect(reason(answer.stdout)).toBe(
      "Nodrail: this policy limits active runs, but this call's run can't be told (it has no session id or working folder, or git didn't answer), so it is blocked.",
    );
    expect(sent.some(({ path }) => path.endsWith("/access"))).toBe(false);
  });

  describe("in watch mode", () => {
    const bash = (command = "ls", tool_use_id = "b1") => ({
      hook_event_name: "PreToolUse",
      tool_use_id,
      tool_name: "Bash",
      tool_input: { command },
    });
    const watchedIn = (root: string) =>
      readRuns(join(root, "runs"))
        .flatMap(({ events }) => events)
        .filter((event) => event.type === "run.watched");
    /** Every decision the hook queued for the control plane. */
    const reported = (root: string) => {
      const file = join(root, ".nodrail", "connect.json");
      const { binding } = decisionDestination(file, {
        HOST_TOKEN: "test-token",
        NODRAIL_URL: HOOK_DESTINATION.url,
      });
      return queued(decisionFolder(root, file, binding)).flatMap((entry) =>
        entry.type === "decision" ? [entry.item] : [],
      );
    };
    const answered = (fields: object) =>
      answering("/access", () => accessAnswer(fields));

    test("a held lock is reported and recorded, never enforced", async () => {
      const { edit, root } = setup({ mode: "watch", reply: heldBy(null) });
      expect((await edit("db/migrations/1.sql")).stdout).toBe("");
      expect(watchedIn(root)).toMatchObject([
        { operation: "file.edit", reason: "path_lock", rule: "migrations" },
      ]);
    });

    test("a lock question left unanswered goes ahead, recorded with the lock", async () => {
      const { edit, root } = setup({
        mode: "watch",
        reply: answering("/touches", () => new Response(null, { status: 503 })),
      });
      expect((await edit("db/migrations/1.sql")).stdout).toBe("");
      expect(watchedIn(root)).toMatchObject([
        { reason: "path_lock", rule: "migrations" },
      ]);
    });

    test("a full run limit goes ahead, recorded here and told as would_deny", async () => {
      const { edit, root } = setup({
        mode: "watch",
        extra: RUN_LIMIT,
        reply: answering("/access", () => fullLimit("project")),
      });
      expect((await edit("src/app.ts")).stdout).toBe("");
      expect(watchedIn(root)).toMatchObject([
        { operation: "file.edit", reason: "limit", rule: "two-runs" },
      ]);
      const [told] = reported(root);
      expect(told).toMatchObject({
        verdict: "would_deny",
        rule: { id: "two-runs" },
      });
      expect(told).not.toHaveProperty("denial");
    });

    test("which call it was stays on this machine: neither its name nor its values are sent", async () => {
      const { run, root, sent } = setup({ mode: "watch" });
      const secret = "hunter2-correct-horse";
      const command = `kubectl delete ${secret}`;
      expect((await run(bash(command))).stdout).toBe("");
      expect(watchedIn(root)).toMatchObject([{ call: "kubectl delete" }]);
      const told = reported(root);
      expect(told).toMatchObject([{ verdict: "would_deny" }]);
      const left =
        JSON.stringify(told) +
        JSON.stringify(
          sent.map(({ path, query, body }) => [path, `${query}`, body]),
        );
      expect(left).not.toContain("kubectl");
      expect(left).not.toContain(secret);
      expect(JSON.stringify(readRuns(join(root, "runs")))).not.toContain(
        secret,
      );
    });

    test("a paused agent is denied, even with a full run limit", async () => {
      const { edit, root } = setup({
        mode: "watch",
        extra: RUN_LIMIT,
        reply: answering("/access", () =>
          fullLimit("project", { paused: true }),
        ),
      });
      expect(reason((await edit("src/app.ts")).stdout)).toContain("is paused");
      expect(watchedIn(root)).toEqual([]);
    });

    test.each([
      [
        "a stopped run",
        {
          run_stopped: {
            at: "2026-01-01T00:00:00.000Z",
            reason: "wrong branch",
            by: "person",
          },
        },
        "wrong branch",
      ],
      [
        "another project's credential",
        { workspace: "elsewhere" },
        "belongs to a different project or environment",
      ],
    ])("%s is denied", async (_name, fields, said) => {
      const { run } = setup({ mode: "watch", reply: answered(fields) });
      expect(reason((await run(bash())).stdout)).toContain(said);
    });

    test("a server that can't answer denies: it can't say the run isn't stopped", async () => {
      const { run } = setup({
        mode: "watch",
        reply: answering("/access", () => new Response(null, { status: 503 })),
      });
      expect(reason((await run(bash())).stdout)).toContain("is blocked");
    });
  });
});

describe("a hook without a control plane", () => {
  test("denies every call a run limit covers", async () => {
    const { edit, run } = setup({ extra: RUN_LIMIT });
    const needs =
      "Nodrail: run limits and path locks are enforced only on a control-plane-managed connection.";
    expect(reason((await edit("src/app.ts")).stdout)).toBe(needs);
    expect(
      reason(
        (
          await run({
            hook_event_name: "PreToolUse",
            tool_use_id: "b1",
            tool_name: "Bash",
            tool_input: { command: "ls" },
          })
        ).stdout,
      ),
    ).toBe(needs);
  });

  test("denies the changes a path lock covers, and only those", async () => {
    const { edit, sent } = setup();
    expect(reason((await edit("db/migrations/1.sql")).stdout)).toBe(
      "Nodrail: run limits and path locks are enforced only on a control-plane-managed connection.",
    );
    expect((await edit("src/app.ts", "t2")).stdout).toBe("");
    expect(sent.some(({ path }) => path.endsWith("/touches"))).toBe(false);
  });

  test("answers SessionStart and SessionEnd quietly", async () => {
    const { run } = setup({ extra: RUN_LIMIT });
    expect(await run({ hook_event_name: "SessionStart" })).toEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
  });
});

/** The docs' issue key, shared with the control plane. */
const ISSUE_KEY = (share = "cloud") => `- contracts:
    keys:
      issue:
        from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\\\d+)"]
        share: ${share}
`;

/** One session per issue key value. */
const PER_ISSUE = (
  fields = "",
  share = "cloud",
) => `${ISSUE_KEY(share)}- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
${fields}`;

/** Two sessions of the same run (the same branch) on issue ENG-1. */
const ENG_1 = { env: { NODRAIL_ISSUE: "ENG-1" } };
const second = { ...ENG_1, session: "session-2" };

describe("a run limit per key value without a control plane", () => {
  test("a second session on the issue is denied, naming the live run and how to free it", async () => {
    const { edit, sent } = setup({ extra: PER_ISSUE() });
    expect((await edit("src/app.ts", "t1", ENG_1)).stdout).toBe("");
    // The first session's next calls renew its lease, and go on.
    expect((await edit("src/app.ts", "t2", ENG_1)).stdout).toBe("");
    expect(reason((await edit("src/app.ts", "t3", second)).stdout)).toMatch(
      /^Nodrail: run limit solo: 1 of 1 live sessions with key\.issue ENG-1 are active in project; the oldest is run acme\/app\/feat-a's, last active less than a minute ago\. Stop that run \(nodrail stop acme\/app\/feat-a --reason <why>\) or end its session; else its lease runs out 10 min from now if it stays quiet\. If that session has ended, `nodrail leases release [0-9a-f]{12} --confirm-ended` frees it now\. Then retry\.$/,
    );
    // Still the first session's: it goes on.
    expect((await edit("src/app.ts", "t4", ENG_1)).stdout).toBe("");
    // Nothing is asked of a control plane.
    expect(sent).toEqual([]);
  });

  test("a call the limit refuses is never recorded: gate_fail_rate counts it nowhere", async () => {
    const extra = `${PER_ISSUE()}- gate: Reviewed before an edit
  id: reviewed
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  requires: [{ agent: reviewer, verdict: pass }]
  otherwise: deny
`;
    const { edit, root } = setup({ extra });
    // The first session's edit reaches the gate, which holds it.
    expect(reason((await edit("src/app.ts", "t1", ENG_1)).stdout)).toContain(
      "reviewed",
    );
    // The second session's is refused by the limit before it is recorded.
    expect(reason((await edit("src/app.ts", "t2", second)).stdout)).toMatch(
      /^Nodrail: run limit solo:/,
    );
    const compiled = compilePolicies([
      { name: "rules.yaml", text: policyFor(root, extra) },
    ]);
    if (!compiled.ok || compiled.document.version === 1)
      throw new Error("the policy compiles");
    const answer = queryRuns(
      readRuns(join(root, "runs")),
      stepQuery.parse({ measures: ["gate_fail_rate"] }),
      { gates: compiled.document.gates, now: new Date() },
    );
    expect(answer.rows).toEqual([
      { group: null, values: { gate_fail_rate: { held: 1, of: 1 } } },
    ]);
  });

  test("with mode: warn the second session goes ahead, told so", async () => {
    const { edit } = setup({ extra: PER_ISSUE("  mode: warn\n") });
    await edit("src/app.ts", "t1", ENG_1);
    const warned = await edit("src/app.ts", "t2", second);
    expect(warned.stdout).toBe("");
    expect(warned.stderr).toContain(
      "Nodrail: warning: run limit solo: 1 of 1 live sessions with key.issue ENG-1 are active in project; the oldest is run acme/app/feat-a's",
    );
    expect(warned.stderr).toContain(
      "This call goes ahead: the limit only warns.",
    );
  });

  test("a lease that ran out is taken over; the old session is then refused", async () => {
    const { edit } = setup({ extra: PER_ISSUE() });
    const start = Date.now();
    await edit("src/app.ts", "t1", { ...ENG_1, now: new Date(start) });
    const later = new Date(start + 11 * 60_000);
    expect(
      (await edit("src/app.ts", "t2", { ...second, now: later })).stdout,
    ).toBe("");
    expect(
      reason((await edit("src/app.ts", "t3", { ...ENG_1, now: later })).stdout),
    ).toContain("1 of 1 live sessions with key.issue ENG-1");
  });

  test("other values, and runs with no value for the key, aren't limited", async () => {
    const { edit } = setup({ extra: PER_ISSUE() });
    await edit("src/app.ts", "t1", ENG_1);
    // A run pins its issue: another issue is another run's.
    expect(
      (
        await edit("src/app.ts", "t2", {
          session: "session-2",
          env: { NODRAIL_ISSUE: "ENG-2", NODRAIL_RUN: "acme/app/feat-b" },
        })
      ).stdout,
    ).toBe("");
    // The repository's branch names no issue: nothing to count.
    for (const session of ["session-3", "session-4"])
      expect(
        (
          await edit("src/app.ts", "t3", {
            session,
            env: { NODRAIL_RUN: "acme/app/plain" },
          })
        ).stdout,
      ).toBe("");
  });

  test("with missing: deny a run with no value for the key is denied", async () => {
    const { edit } = setup({ extra: PER_ISSUE("  missing: deny\n") });
    expect(reason((await edit("src/app.ts")).stdout)).toBe(
      "Nodrail: run limit solo counts live sessions per key.issue, and this call has no value for it. Give it one from a source key issue declares (see keys: in nodrail.yaml).",
    );
    expect((await edit("src/app.ts", "t2", ENG_1)).stdout).toBe("");
  });

  test("the key's value is read from the branch", async () => {
    const { edit, root } = setup({ extra: PER_ISSUE() });
    spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/ENG-7-fix"], {
      cwd: root,
    });
    await edit("src/app.ts");
    expect(
      reason((await edit("src/app.ts", "t2", { session: "session-2" })).stdout),
    ).toContain("1 of 1 live sessions with key.issue ENG-7");
  });

  test("SessionEnd gives the lease back at once; a start told the issue is taken", async () => {
    const { edit, run } = setup({ extra: PER_ISSUE() });
    const start = await run({ hook_event_name: "SessionStart" }, ENG_1);
    expect(start).toEqual({ code: 0, stdout: "", stderr: "" });
    const told = await run(
      { hook_event_name: "SessionStart", session_id: "session-2" },
      ENG_1,
    );
    expect(
      JSON.parse(told.stdout).hookSpecificOutput.additionalContext,
    ).toContain("1 of 1 live sessions with key.issue ENG-1");
    expect(reason((await edit("src/app.ts", "t1", second)).stdout)).toContain(
      "issue ENG-1",
    );
    expect(
      await run({ hook_event_name: "SessionEnd", reason: "exit" }, ENG_1),
    ).toEqual({ code: 0, stdout: "", stderr: "" });
    expect((await edit("src/app.ts", "t2", second)).stdout).toBe("");
  });

  test("a session that moves to another issue gives its old one back at once", async () => {
    const { edit } = setup({ extra: PER_ISSUE() });
    await edit("src/app.ts", "t1", {
      env: { NODRAIL_ISSUE: "ENG-1", NODRAIL_RUN: "acme/app/one" },
    });
    const other = {
      session: "session-2",
      env: { NODRAIL_ISSUE: "ENG-1", NODRAIL_RUN: "acme/app/other" },
    };
    expect(reason((await edit("src/app.ts", "t2", other)).stdout)).toContain(
      "issue ENG-1",
    );
    // The first session now works in a run on ENG-2.
    expect(
      (
        await edit("src/app.ts", "t3", {
          env: { NODRAIL_ISSUE: "ENG-2", NODRAIL_RUN: "acme/app/two" },
        })
      ).stdout,
    ).toBe("");
    expect((await edit("src/app.ts", "t4", other)).stdout).toBe("");
  });

  test("a stopped run lets go of its issue", async () => {
    const { edit, root } = setup({ extra: PER_ISSUE() });
    const one = {
      env: { NODRAIL_ISSUE: "ENG-1", NODRAIL_RUN: "acme/app/one" },
    };
    const two = {
      session: "session-2",
      env: { NODRAIL_ISSUE: "ENG-1", NODRAIL_RUN: "acme/app/two" },
    };
    await edit("src/app.ts", "t1", one);
    expect(reason((await edit("src/app.ts", "t2", two)).stdout)).toContain(
      "run acme/app/one",
    );
    stopInLedger(join(root, "runs"), "acme/app/one", {
      reason: "duplicate work",
      at: new Date(),
    });
    expect((await edit("src/app.ts", "t3", two)).stdout).toBe("");
  });

  test("a limit across the project still denies every call; one that warns says it isn't counted", async () => {
    const { edit } = setup({
      extra: `${RUN_LIMIT}- run_limit: Watch the environment
  id: watched
  max_active_runs: 3
  across: environment
  mode: warn
`,
    });
    expect(reason((await edit("src/app.ts")).stdout)).toBe(
      "Nodrail: run limits and path locks are enforced only on a control-plane-managed connection.",
    );
    const warned = setup({
      extra: `- run_limit: Watch the environment
  id: watched
  max_active_runs: 3
  across: environment
  mode: warn
`,
    });
    const answer = await warned.edit("src/app.ts");
    expect(answer.stdout).toBe("");
    expect(answer.stderr).toContain(
      "Nodrail: warning: run limit watched isn't counted here: run limits and path locks are enforced only on a control-plane-managed connection.",
    );
  });
});

describe("a run limit per key value on a connected hook", () => {
  test("sends the shared key; a full limit names the live run, and one that warns lets the call through", async () => {
    const holder = {
      run: "acme/app/feat-a",
      idle_seconds: 150,
      expires_in_seconds: 450,
    };
    const { edit, sent } = setup({
      mode: "on",
      extra: PER_ISSUE(),
      reply: answering("/access", (url) =>
        url.searchParams.get("session") === sha("session-2").slice(0, 32)
          ? accessAnswer({
              run_limit: {
                id: "solo",
                max: 1,
                active: 1,
                across: "project",
                per: "key.issue",
                value: "ENG-1",
                holder,
              },
            })
          : accessAnswer({
              run_limit_warning: {
                id: "solo",
                max: 1,
                active: 1,
                across: "project",
                per: "key.issue",
                value: "ENG-1",
                holder,
              },
            }),
      ),
    });
    expect(reason((await edit("src/app.ts", "t1", second)).stdout)).toBe(
      "Nodrail: run limit solo: 1 of 1 live sessions with key.issue ENG-1 are active in project; the oldest is run acme/app/feat-a's, last active 3 min ago. Stop that run in the console or end its session; else its lease runs out 8 min from now if it stays quiet. Then retry.",
    );
    const warned = await edit("src/app.ts", "t2", ENG_1);
    expect(warned.stdout).toBe("");
    expect(warned.stderr).toContain(
      "Nodrail: warning: run limit solo: 1 of 1 live sessions with key.issue ENG-1",
    );
    expect(
      sent
        .filter(({ path }) => path.endsWith("/access"))
        .map(({ query }) => query.get("key.issue")),
    ).toEqual(["ENG-1", "ENG-1"]);
  });

  test("a value read from the branch is sent when the key is shared", async () => {
    const { edit, root, sent } = setup({ mode: "on", extra: PER_ISSUE() });
    spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/ENG-9-fix"], {
      cwd: root,
    });
    await edit("src/app.ts", "t1", { env: { NODRAIL_RUN: "acme/app/b" } });
    expect(
      sent
        .filter(({ path }) => path.endsWith("/access"))
        .map(({ query }) => query.get("key.issue")),
    ).toEqual(["ENG-9"]);
  });

  test("a key kept local never reaches the control plane", async () => {
    const { edit, sent } = setup({
      mode: "on",
      extra: PER_ISSUE("", "local"),
    });
    await edit("src/app.ts", "t1", ENG_1);
    const asked = sent.filter(({ path }) => path.endsWith("/access"));
    expect(asked).toHaveLength(1);
    expect([...asked[0]!.query.keys()].some((k) => k.startsWith("key."))).toBe(
      false,
    );
  });
});
