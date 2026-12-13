// Loop guards and stopped runs through the real hook: Claude Code events into
// `nodrail-policy hook`, in a scratch git repository, with the ledger where it
// really goes. A guard denies the repeat and names it; a stopped run denies
// every call until a person resumes it; watch mode only reports.
import {
  appendFileSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, test } from "vitest";
import { describeToolCall } from "../src/actions.ts";
import { runPolicyCommandLine } from "../src/command-line.ts";
import { compilePolicies } from "../src/compile.ts";
import { reportedVerdict, type Observed } from "../src/hook-telemetry.ts";
import {
  MAX_EVENTS,
  readRun,
  readWholeRun,
  record,
  runFile,
} from "../src/ledger.ts";
import { callDigest } from "../src/call-digest.ts";
import { runEventSpan } from "../src/reporting-spans.ts";
import { runHook } from "../src/run-hook.ts";
import type { RunEvent } from "../src/runs.ts";
import {
  handOverStop,
  latestStop,
  ledgerStop,
  resumeInLedger,
  stopInLedger,
  stopReason,
  stopRefusal,
  tellStop,
} from "../src/run-stop.ts";
import { cli } from "./run-cli.ts";
import { connectFolder } from "./support/connected-folder.ts";
import { expectGrowth } from "./support/growth.ts";
import { commitAll, hookAnswer, scratchRepo } from "./support/hook-answers.ts";

const GIT_TESTS = 30_000;

const SHELL = `- rule: Shell
  tool: shell
  operation: command.compound
  resource: { kind: command, match: any }
  effect: allow
- rule: Look around
  command: { prefix: ls }
  effect: allow
- rule: Git
  command: { prefix: git }
  effect: allow
`;

const GUARDED = `- required_engine_version: 6
${SHELL}- guard: Same call again and again
  id: no-repeats
  repeats: 5
  tool: shell
- guard: Failing call breaker
  id: breaker
  failures: 3
`;

const STOPPING = `- required_engine_version: 6
${SHELL}- guard: Same call again and again
  id: no-repeats
  repeats: 2
  then: stop_run
`;

function place(rules: string) {
  const { repo, file } = scratchRepo(rules, "nodrail-stop-", "feature/loop");
  return {
    repo,
    file,
    ledger: join(repo, ".git", "nodrail", "runs"),
    run: `${basename(repo)}/feature/loop`,
  };
}

type Place = ReturnType<typeof place>;

let calls = 0;
/** Claude Code's Bash input: the command, and the wording the model adds. */
type Worded = { description?: string; timeout?: number };
const event = (
  repo: string,
  name: string,
  command: string,
  id?: string,
  worded: Worded = {},
) =>
  JSON.stringify({
    hook_event_name: name,
    session_id: "s-1",
    cwd: repo,
    tool_name: "Bash",
    tool_input: { command, ...worded },
    tool_use_id: id ?? `t${(calls += 1)}`,
  });

const bash = async (
  at: Place,
  command: string,
  id?: string,
  worded: Worded = {},
) =>
  hookAnswer(
    (
      await cli(
        ["hook", at.file],
        event(at.repo, "PreToolUse", command, id, worded),
      )
    ).stdout,
  );
const outcome = (at: Place, command: string, id: string, failed: boolean) =>
  cli(
    ["hook", at.file],
    event(at.repo, failed ? "PostToolUseFailure" : "PostToolUse", command, id),
  );

/** The actions the run's ledger recorded. */
const actionsOf = (at: Place) =>
  readRun(at.ledger, at.run).filter((entry) => entry.type === "action");

/** What the ledger records for a Bash call: the described call's digest. */
const digestOf = (command: string) =>
  callDigest(describeToolCall("Bash", { command })!)!;

describe("loop guards in the hook", { timeout: GIT_TESTS }, () => {
  test("the sixth identical call is denied, naming the repeat; another input goes ahead", async () => {
    const at = place(GUARDED);
    for (let index = 0; index < 5; index += 1)
      expect((await bash(at, "ls -la")).permissionDecision).toBe("allow");
    expect(await bash(at, "ls -la")).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason:
        "Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5). Change the approach or the input, then retry.",
    });
    // Repeating the denied call keeps it denied: denied attempts count.
    expect((await bash(at, "ls -la")).permissionDecisionReason).toContain(
      "6 times in a row (limit 5)",
    );
    expect((await bash(at, "ls src")).permissionDecision).toBe("allow");
    const actions = actionsOf(at);
    expect(actions.map((entry) => entry.input_sha256)).toEqual([
      ...Array(7).fill(digestOf("ls -la")),
      digestOf("ls src"),
    ]);
    expect(actions.map((entry) => entry.outcome)).toEqual([
      "allow",
      "allow",
      "allow",
      "allow",
      "allow",
      "deny",
      "deny",
      "allow",
    ]);
    // The ledger holds the digest only, never the command.
    expect(JSON.stringify(readRun(at.ledger, at.run))).not.toContain("ls -la");
  });

  test("a repeat is caught when Claude Code words each call differently", async () => {
    // Claude Code's Bash input carries a free-text description the model
    // writes anew for each call, and sometimes a timeout: neither is the call.
    const at = place(GUARDED);
    const wordings: Worded[] = [
      { description: "Show working tree status" },
      { description: "Check git status" },
      { description: "Check the repository status", timeout: 60_000 },
      { description: "See what changed" },
      { description: "Status of the working tree", timeout: 120_000 },
    ];
    for (const worded of wordings)
      expect(
        (await bash(at, "git status", undefined, worded)).permissionDecision,
      ).toBe("allow");
    expect(
      (
        await bash(at, "git status", undefined, {
          description: "Check status again",
        })
      ).permissionDecisionReason,
    ).toBe(
      "Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5). Change the approach or the input, then retry.",
    );
    // Another command is another call, however it is worded.
    expect(
      (
        await bash(at, "git diff", undefined, {
          description: "Check status again",
        })
      ).permissionDecision,
    ).toBe("allow");
    const actions = actionsOf(at);
    expect(actions.map((entry) => entry.input_sha256)).toEqual([
      ...Array(6).fill(digestOf("git status")),
      digestOf("git diff"),
    ]);
    // Neither the command nor its wording is in the ledger.
    const ledger = JSON.stringify(readRun(at.ledger, at.run));
    expect(ledger).not.toContain("git status");
    expect(ledger).not.toContain("Check status again");
  });

  test("three identical failures open the breaker; a success closes it", async () => {
    const at = place(GUARDED);
    for (const id of ["f1", "f2", "f3"]) {
      expect((await bash(at, "ls missing", id)).permissionDecision).toBe(
        "allow",
      );
      await outcome(at, "ls missing", id, true);
    }
    expect((await bash(at, "ls missing", "f4")).permissionDecisionReason).toBe(
      "Nodrail: guard breaker: shell failed with the same input 3 times in a row (limit 3). Change the approach or the input, then retry.",
    );
    const results = readRun(at.ledger, at.run).filter(
      (entry) => entry.type === "action.result",
    );
    expect(results).toEqual(
      ["f1", "f2", "f3"].map((id) => ({
        type: "action.result",
        step: null,
        agent: "main",
        at: expect.any(String),
        key: `claude-code:${id}`,
        input_sha256: digestOf("ls missing"),
        execution: "failed",
      })),
    );
    // A different call by the agent closes the breaker; a success records one.
    expect((await bash(at, "ls", "o1")).permissionDecision).toBe("allow");
    await outcome(at, "ls", "o1", false);
    // A repeated outcome adds nothing: the first word stands.
    await outcome(at, "ls", "o1", true);
    expect((await bash(at, "ls missing", "f5")).permissionDecision).toBe(
      "allow",
    );
    const last = readRun(at.ledger, at.run).filter(
      (entry) => entry.type === "action.result",
    );
    expect(last.map((entry) => entry.execution)).toEqual([
      "failed",
      "failed",
      "failed",
      "succeeded",
    ]);
  });

  test("then: stop_run stops the run; every call is denied until a person resumes it", async () => {
    const at = place(STOPPING);
    await bash(at, "ls");
    await bash(at, "ls");
    const tripped = await bash(at, "ls");
    // The run is stopped: the agent isn't told to retry where every call is denied.
    expect(tripped.permissionDecisionReason).toBe(
      "Nodrail: guard no-repeats: shell ran with the same input 2 times in a row (limit 2), so the run is stopped. A person can resume it in the console or with nodrail resume.",
    );
    const stop = latestStop(readRun(at.ledger, at.run));
    expect(stop).toEqual({
      type: "run.stopped",
      at: expect.any(String),
      by: "guard",
      guard: "no-repeats",
      reason:
        "guard no-repeats: shell ran with the same input 2 times in a row (limit 2)",
    });
    // Even a call a rule allows is denied now, and isn't recorded.
    const before = readRun(at.ledger, at.run).length;
    expect((await bash(at, "pwd && ls")).permissionDecisionReason).toBe(
      `Nodrail: run ${at.run} was stopped (guard): guard no-repeats: shell ran with the same input 2 times in a row (limit 2). A person can resume it in the console or with nodrail resume.`,
    );
    expect(readRun(at.ledger, at.run)).toHaveLength(before);
    expect(resumeInLedger(at.ledger, at.run, new Date())).toEqual({
      changed: true,
      stop: null,
    });
    expect(readRun(at.ledger, at.run).at(-1)).toMatchObject({
      type: "run.resumed",
      by: "person",
    });
    expect((await bash(at, "pwd && ls")).permissionDecision).toBe("allow");
  });

  test("Codex: its PostToolUse doesn't say a call failed, so no result is recorded and the breaker neither trips nor closes", () => {
    const at = place(GUARDED);
    const compiled = compilePolicies([{ name: "rules.yaml", text: GUARDED }]);
    if (!compiled.ok) throw new Error("did not compile");
    const options = {
      document: compiled.document,
      now: new Date(),
      unmatched: "deny" as const,
      host: "codex" as const,
    };
    const env = { ...process.env, HOME: at.repo };
    const call = (name: string, id: string) =>
      runHook(event(at.repo, name, "ls missing", id), options, env);
    for (const id of ["c1", "c2", "c3", "c4"]) {
      expect(hookAnswer(call("PreToolUse", id).stdout).permissionDecision).toBe(
        "allow",
      );
      call("PostToolUse", id);
    }
    const entries = readRun(at.ledger, at.run);
    expect(entries.filter((entry) => entry.type === "action")).toHaveLength(4);
    expect(entries.some((entry) => entry.type === "action.result")).toBe(false);
  });

  test("watch mode reports would_deny and never stops the run", () => {
    const at = place(STOPPING);
    const compiled = compilePolicies([{ name: "rules.yaml", text: STOPPING }]);
    if (!compiled.ok) throw new Error("did not compile");
    const seen: Observed[] = [];
    const options = {
      document: compiled.document,
      now: new Date(),
      unmatched: "deny" as const,
      watch: true,
      observe: (item: Observed) => seen.push(item),
    };
    const env = { ...process.env, HOME: at.repo };
    for (let index = 0; index < 4; index += 1)
      runHook(event(at.repo, "PreToolUse", "ls", `w${index}`), options, env);
    expect(seen.map(reportedVerdict)).toEqual([
      "allow",
      "allow",
      "would_deny",
      "would_deny",
    ]);
    expect(latestStop(readRun(at.ledger, at.run))).toBeNull();
  });
});

describe("a person stopping a local run", { timeout: GIT_TESTS }, () => {
  test("rules with no ledger still honour nodrail stop, and a resume lets calls through", async () => {
    const at = place(SHELL);
    expect((await bash(at, "ls")).permissionDecision).toBe("allow");
    expect(ledgerStop({ cwd: at.repo, session_id: "s-1" }, process.env)).toBe(
      null,
    );
    expect(
      stopInLedger(at.ledger, at.run, {
        reason: "  wrong\n branch  ",
        at: new Date(),
      }),
    ).toMatchObject({ changed: true, stop: { reason: "wrong branch" } });
    // Stopping again keeps the first reason.
    expect(
      stopInLedger(at.ledger, at.run, { reason: "again", at: new Date() }),
    ).toMatchObject({ changed: false, stop: { reason: "wrong branch" } });
    expect(await bash(at, "ls")).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: `Nodrail: run ${at.run} was stopped (person): wrong branch. A person can resume it in the console or with nodrail resume.`,
    });
    expect(resumeInLedger(at.ledger, at.run, new Date()).changed).toBe(true);
    expect(resumeInLedger(at.ledger, at.run, new Date())).toEqual({
      changed: false,
      stop: null,
    });
    expect((await bash(at, "ls")).permissionDecision).toBe("allow");
  });

  test("a run with a ledger checks the stop before the rules", async () => {
    const at = place(GUARDED);
    stopInLedger(at.ledger, at.run, { reason: "enough", at: new Date() });
    expect((await bash(at, "ls")).permissionDecisionReason).toBe(
      `Nodrail: run ${at.run} was stopped (person): enough. A person can resume it in the console or with nodrail resume.`,
    );
  });

  test("a stop needs a reason; an unreadable ledger blocks rather than ignoring a stop", async () => {
    const at = place(SHELL);
    expect(() =>
      stopInLedger(at.ledger, at.run, { reason: " \n", at: new Date() }),
    ).toThrow("A stop needs a reason.");
    stopInLedger(at.ledger, at.run, { reason: "x", at: new Date() });
    const file = readdirSync(at.ledger).find((name) =>
      name.endsWith(".jsonl"),
    )!;
    writeFileSync(join(at.ledger, file), "not json\n{}\n");
    const answer = await bash(at, "ls");
    expect(answer.permissionDecision).toBe("deny");
    expect(answer.permissionDecisionReason).toContain("can't be read");
  });

  test("stop words: one line, at most 500 characters, and a clean sentence", () => {
    expect(stopReason(`a${"b".repeat(600)}`)).toHaveLength(500);
    expect(stopRefusal("r", { by: "guard", reason: "loops. " })).toBe(
      "Nodrail: run r was stopped (guard): loops. A person can resume it in the console or with nodrail resume.",
    );
    // A reason full of spaces that never ends in one is read in linear time.
    const spaced = `a${" \t".repeat(50_000)}b`;
    expect(stopRefusal("r", { by: "person", reason: spaced })).toContain(
      "b. A person",
    );
    expectGrowth({
      size: 50_000,
      input: (size, turn) => `a${turn}${" \t".repeat(size)}b`,
      run: (reason) => stopRefusal("r", { by: "person", reason }),
    });
    expect(stopRefusal("r", { by: "person", reason: " x .. \n" })).toContain(
      ": x. A person",
    );
  });
});

/** A folder connected to a control plane that `serve` answers for. */
function connected(rules: string) {
  const at = place(rules);
  const state = { stopStatus: (): number => 200 };
  commitAll(at.repo);
  const { config, digest, destination } = connectFolder(at.repo, rules);
  const hook = async (
    stdin: string,
    access: (url: URL) => Record<string, unknown>,
    told: { path: string; body: unknown }[] = [],
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    await runPolicyCommandLine(["hook", "--connect", config], {
      log: (text) => out.push(text),
      error: (text) => err.push(text),
      write: (text) => out.push(text),
      writeError: (text) => err.push(text),
      readStdin: async () => stdin,
      cwd: at.repo,
      home: at.repo,
      env: {
        HOME: at.repo,
        HOST_TOKEN: "host-test",
        NODRAIL_URL: destination.url,
      },
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/runtime/policy"))
          return Response.json({ source: { digest, text: rules } });
        if (url.pathname.endsWith("/runtime/access"))
          return Response.json({
            agent: "host-test",
            paused: false,
            workspace: "acme",
            environment: "development",
            project_id: null,
            ...access(url),
          });
        if (url.pathname.endsWith("/runtime/runs/stop")) {
          told.push({
            path: url.pathname,
            body: JSON.parse(init?.body as string),
          });
          const status = state.stopStatus();
          return status === 200
            ? Response.json({ stopped: true })
            : new Response(null, { status });
        }
        return new Response(null, { status: 404 });
      },
    });
    return { answer: hookAnswer(out.join("")), stderr: err.join("") };
  };
  return {
    ...at,
    hook,
    /** The same project from now on enforcing, or only watching. */
    enforce(mode: "on" | "watch") {
      connectFolder(at.repo, rules, mode);
    },
    /** How the control plane answers a guard's stop from now on. */
    answerStops(answer: () => number) {
      state.stopStatus = answer;
    },
  };
}

describe("a connected run", { timeout: GIT_TESTS }, () => {
  test("the access check names the run, and a stopped run is refused first", async () => {
    const at = connected(GUARDED);
    const asked: (string | null)[] = [];
    const { answer } = await at.hook(
      event(at.repo, "PreToolUse", "ls"),
      (url) => {
        asked.push(url.searchParams.get("run"));
        return {
          paused: true,
          reason: "Access for host-test is paused: rotating keys",
          run_stopped: {
            at: "2026-11-28T10:00:00.000Z",
            by: "person",
            reason: "Stop: the branch is wrong",
          },
        };
      },
    );
    expect(asked).toEqual([at.run]);
    expect(answer.permissionDecisionReason).toBe(
      `Nodrail: run ${at.run} was stopped (person): Stop: the branch is wrong. A person can resume it in the console or with nodrail resume.`,
    );
    const paused = await at.hook(event(at.repo, "PreToolUse", "ls"), () => ({
      paused: true,
      reason: "Access for host-test is paused: rotating keys",
      run_stopped: null,
    }));
    expect(paused.answer.permissionDecisionReason).toBe(
      "Nodrail: Access for host-test is paused: rotating keys",
    );
  });

  test("a guard's stop is told to the control plane, which then holds the stop", async () => {
    const at = connected(STOPPING);
    const told: { path: string; body: unknown }[] = [];
    const free = () => ({ run_stopped: null });
    await at.hook(event(at.repo, "PreToolUse", "ls"), free, told);
    await at.hook(event(at.repo, "PreToolUse", "ls"), free, told);
    const tripped = await at.hook(
      event(at.repo, "PreToolUse", "ls"),
      free,
      told,
    );
    expect(tripped.answer.permissionDecisionReason).toContain(
      "guard no-repeats",
    );
    expect(told).toEqual([
      {
        path: "/api/v1/runtime/runs/stop",
        body: {
          run: at.run,
          guard: "no-repeats",
          reason:
            "guard no-repeats: shell ran with the same input 2 times in a row (limit 2)",
        },
      },
    ]);
    // Once the control plane holds the stop, the ledger hands it over: the
    // stop is history here, so a resume in the console is the one that
    // counts, and the folder used without the control plane isn't blocked.
    const entries = readRun(at.ledger, at.run);
    expect(entries.at(-2)).toMatchObject({ type: "run.stopped", by: "guard" });
    expect(entries.at(-1)).toMatchObject({
      type: "run.resumed",
      by: "control_plane",
    });
    expect(latestStop(entries)).toBeNull();
    const after = await at.hook(
      event(at.repo, "PreToolUse", "pwd && ls"),
      free,
      told,
    );
    expect(after.answer.permissionDecision).toBe("allow");
    expect(told).toHaveLength(1);
    expect(ledgerStop({ cwd: at.repo, session_id: "s-1" }, process.env)).toBe(
      null,
    );
  });

  test("a guard's stop the control plane wasn't told stays here, and is told again", async () => {
    const at = connected(STOPPING);
    const told: { path: string; body: unknown }[] = [];
    const free = () => ({ run_stopped: null });
    let down = true;
    const hook = (command: string) =>
      at.hook(event(at.repo, "PreToolUse", command), free, told);
    at.answerStops(() => (down ? 503 : 200));
    await hook("ls");
    await hook("ls");
    const tripped = await hook("ls");
    expect(tripped.stderr).toContain(
      "the control plane answered 503; the run stays stopped here, and the next call tells it again.",
    );
    // The control plane says the run goes on, but it never had the stop:
    // another call is still denied, and the stop is told again.
    const pending = await hook("pwd && ls");
    expect(pending.answer.permissionDecisionReason).toBe(
      `Nodrail: run ${at.run} was stopped (guard): guard no-repeats: shell ran with the same input 2 times in a row (limit 2). A person can resume it in the console or with nodrail resume.`,
    );
    expect(told).toHaveLength(2);
    down = false;
    expect((await hook("pwd && ls")).answer.permissionDecisionReason).toBe(
      pending.answer.permissionDecisionReason,
    );
    expect(told).toHaveLength(3);
    expect(readRun(at.ledger, at.run).at(-1)).toMatchObject({
      type: "run.resumed",
      by: "control_plane",
    });
    // Held there now: its access check decides, and here it goes ahead.
    expect((await hook("pwd && ls")).answer.permissionDecision).toBe("allow");
    expect(told).toHaveLength(3);
  });

  test("a guard's stop the control plane refuses for good is resumed here", async () => {
    const at = connected(STOPPING);
    const told: { path: string; body: unknown }[] = [];
    const free = () => ({ run_stopped: null });
    const hook = (command: string) =>
      at.hook(event(at.repo, "PreToolUse", command), free, told);
    // A control plane older than the CLI: it has no route for the stop.
    at.answerStops(() => 404);
    await hook("ls");
    await hook("ls");
    const tripped = await hook("ls");
    expect(tripped.stderr).toContain(
      `the control plane refused it (404), so its console can't resume it. The run stays stopped here until a person runs \`nodrail resume ${at.run}\` in this folder`,
    );
    expect((await hook("pwd && ls")).answer.permissionDecision).toBe("deny");
    expect(told).toHaveLength(2);
    // What \`nodrail resume\` does in a connected folder holding such a stop.
    expect(resumeInLedger(at.ledger, at.run, new Date()).changed).toBe(true);
    expect((await hook("pwd && ls")).answer.permissionDecision).toBe("allow");
    expect(told).toHaveLength(2);
  });

  test("in audit mode a guard's stop the control plane hasn't taken still holds, and is told again", async () => {
    const at = connected(STOPPING);
    const told: { path: string; body: unknown }[] = [];
    const free = () => ({ run_stopped: null });
    let down = true;
    const hook = (command: string) =>
      at.hook(event(at.repo, "PreToolUse", command), free, told);
    at.answerStops(() => (down ? 503 : 200));
    for (let call = 0; call < 3; call += 1) await hook("ls");
    expect(told).toHaveLength(1);
    at.enforce("watch");
    const pending = await hook("pwd && ls");
    expect(pending.answer.permissionDecision).toBe("deny");
    expect(pending.answer.permissionDecisionReason).toContain(
      `run ${at.run} was stopped (guard): guard no-repeats`,
    );
    expect(told).toHaveLength(2);
    down = false;
    expect((await hook("pwd && ls")).answer.permissionDecision).toBe("deny");
    expect(told).toHaveLength(3);
    // The control plane holds it now, and says the run goes on.
    expect((await hook("pwd && ls")).answer.permissionDecision).toBe("allow");
    expect(told).toHaveLength(3);
  });

  test("a guard's stop in a very long run is handed over", () => {
    const at = place(STOPPING);
    const stop = {
      type: "run.stopped",
      at: "2026-12-12T10:00:00.000Z",
      by: "guard",
      guard: "no-repeats",
      reason: "loops",
    } as const;
    record(at.ledger, at.run, stop);
    const file = runFile(at.ledger, at.run);
    appendFileSync(file, readFileSync(file, "utf8").repeat(MAX_EVENTS));
    expect(handOverStop(at.ledger, at.run, new Date())).toBe(true);
    expect(latestStop(readWholeRun(at.ledger, at.run))).toBeNull();
  });

  test("telling the control plane can fail; the hook only warns", async () => {
    const stop = { run: "r", guard: "g", reason: "loops" };
    expect(
      await tellStop(
        {
          url: "https://nodrail.example",
          token: "t",
          fetch: async () => new Response(null, { status: 503 }),
        },
        stop,
      ),
    ).toBe(
      "Nodrail: guard g stopped run r here, but the control plane answered 503; the run stays stopped here, and the next call tells it again.\n",
    );
    expect(
      await tellStop(
        {
          url: "https://nodrail.example",
          token: "t",
          fetch: async () => {
            throw new Error("offline");
          },
        },
        stop,
      ),
    ).toContain("couldn't be told (offline)");
    const answered = (status: number) =>
      tellStop(
        {
          url: "https://nodrail.example",
          token: "t",
          fetch: async () => new Response(null, { status }),
        },
        stop,
      );
    for (const status of [408, 429, 500])
      expect(await answered(status)).toContain(
        `answered ${status}; the run stays stopped here, and the next call tells it again.`,
      );
    for (const status of [400, 403, 404, 422])
      expect(await answered(status)).toBe(
        `Nodrail: guard g stopped run r here, but the control plane refused it (${status}), so its console can't resume it. The run stays stopped here until a person runs \`nodrail resume r\` in this folder; each call tells the control plane again meanwhile.\n`,
      );
  });
});

describe("what leaves the machine", { timeout: GIT_TESTS }, () => {
  const span = (entry: RunEvent) =>
    runEventSpan({ run: "r", event: entry, host: "claude-code", machine: "m" })
      .attributes;
  const at = "2026-11-28T10:00:00.000Z";

  test("an action carries its input digest, a result its execution", () => {
    const input = digestOf("ls");
    expect(
      span({
        type: "action",
        step: null,
        agent: "main",
        at,
        tool: "shell",
        operation: "command.run",
        outcome: "allow",
        input_sha256: input,
      }),
    ).toMatchObject({ "nodrail.input_sha256": input });
    expect(
      span({
        type: "action.result",
        step: "s1",
        agent: "dev",
        at,
        key: "claude-code:t1",
        input_sha256: input,
        execution: "failed",
      }),
    ).toMatchObject({
      "nodrail.run.event": "action.result",
      "nodrail.execution": "failed",
      "nodrail.agent": "dev",
      "nodrail.step": "s1",
    });
  });

  test("a stop reports who and which guard, never why", () => {
    const stopped = span({
      type: "run.stopped",
      at,
      by: "guard",
      guard: "no-repeats",
      reason: "secret words",
    });
    expect(stopped).toMatchObject({
      "nodrail.run.event": "run.stopped",
      "nodrail.stop.by": "guard",
      "nodrail.stop.guard": "no-repeats",
      "nodrail.agent": "main",
    });
    expect(JSON.stringify(stopped)).not.toContain("secret");
    expect(span({ type: "run.resumed", at, by: "person" })).toMatchObject({
      "nodrail.stop.by": "person",
    });
  });

  test("nodrail-policy runs show lists stops, resumes and results", async () => {
    const where = place(GUARDED);
    process.env.NODRAIL_LEDGER = where.ledger;
    try {
      await bash(where, "ls", "r1");
      await outcome(where, "ls", "r1", false);
      stopInLedger(where.ledger, where.run, {
        reason: "lunch",
        at: new Date(),
      });
      resumeInLedger(where.ledger, where.run, new Date());
      const shown = (await cli(["runs", "show", where.run])).stdout;
      expect(shown).toContain("main call claude-code:r1 succeeded");
      expect(shown).toContain("run stopped by a person: lunch");
      expect(shown).toContain("run resumed by a person");
      const report = await cli(["runs", "report"]);
      expect(report.code).toBe(0);
    } finally {
      delete process.env.NODRAIL_LEDGER;
    }
  });
});
