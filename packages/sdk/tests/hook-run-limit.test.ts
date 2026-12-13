import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { runLimitGate } from "../src/hook-run-limit.ts";
import { withRunLimits, withWarning } from "../src/limit-on-access.ts";
import { record } from "../src/ledger.ts";
import { runHook } from "../src/run-hook.ts";
import { compilePolicies } from "../src/yaml.ts";

// A hook's run limits without a control plane, asked directly.

const document = (fields = "") => {
  const compiled = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 6
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }
- run_limit: Solo
  id: solo
  max_active_runs: 1
  per: key.issue
${fields}`,
    },
  ]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};

/** A folder outside git, whose Nodrail directory is under its own HOME. */
function home() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-limit-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Local project-scoped dispatch leases require a real Git clone. */
function gitHome() {
  const root = home();
  const initialized = spawnSync("git", ["init", "--quiet"], { cwd: root });
  if (initialized.status !== 0)
    throw new Error("could not initialize Git test repo");
  return root;
}

const call = (cwd: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "s1",
    cwd,
    tool_name: "Bash",
    tool_input: { command: "ls" },
    ...fields,
  });

describe("run limits at a hook without a control plane", () => {
  test("a grouped project limit counts synchronous Agent dispatches by a validated reported scalar", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (
      session_id: string,
      tool_use_id: string,
      customer_ref: string,
    ) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: {
          subagent_type: "worker",
          prompt: `Work on this.\n\n\`\`\`nodrail-brief\ncustomer_ref: ${customer_ref}\n\`\`\``,
        },
      });
    // Codex never reports a dispatch's end: there a deny limit only warns,
    // so the same policy keeps denying on Claude Code.
    const codex = runLimitGate(call(cwd, { tool_name: "spawn_agent" }), {
      ...place,
      host: "codex",
    });
    expect(codex.refusal).toBeUndefined();
    expect(codex.warning).toContain(
      "codex doesn't report when a dispatch ends; use Claude Code. This call goes ahead: on this host the limit only warns.",
    );
    // A Claude Code dispatch it can't count is still blocked.
    expect(
      runLimitGate(
        call(cwd, {
          tool_name: "Agent",
          tool_input: { subagent_type: "worker", run_in_background: true },
        }),
        place,
      ).refusal,
    ).toContain(
      "background Agent calls have no synchronous completion boundary",
    );
    // A host that can't count dispatches still runs every other call.
    expect(runLimitGate(call(cwd), { ...place, host: "codex" })).toEqual({});
    expect(runLimitGate(call(cwd), place)).toEqual({});
    expect(
      runLimitGate(dispatch("s1", "call-1", "acme"), place).refusal,
    ).toBeUndefined();
    const full = runLimitGate(dispatch("s2", "call-2", "acme"), place);
    expect(full.refusal).toContain(
      "1 of 1 subagent dispatches with brief.customer_ref acme are active in project",
    );
    expect(
      runLimitGate(dispatch("s3", "call-3", "other"), place).refusal,
    ).toBeUndefined();
    runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s1",
        tool_name: "Agent",
        tool_use_id: "call-1",
        cwd,
      }),
      { document: compiled.document, now: place.now, unmatched: "allow" },
      place.env,
    );
    expect(
      runLimitGate(dispatch("s2", "call-2", "acme"), place).refusal,
    ).toBeUndefined();
  });

  test("an unresolved dispatch stays counted, named by its session, until SessionEnd", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (session_id: string, tool_use_id: string) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: {
          subagent_type: "worker",
          prompt: `\`\`\`nodrail-brief\ncustomer_ref: acme\n\`\`\``,
        },
      });
    expect(
      runLimitGate(dispatch("s1", "call-1"), place).refusal,
    ).toBeUndefined();
    const quiet = runLimitGate(dispatch("s2", "call-2"), {
      ...place,
      now: new Date("2026-01-01T00:09:00Z"),
    });
    const ref = createHash("sha256").update("s1").digest("hex").slice(0, 12);
    expect(quiet.refusal).toBe(
      `Nodrail: run limit one-per-customer: 1 of 1 subagent dispatches with brief.customer_ref acme are active in project; the oldest is session ${ref}'s, last active 9 min ago. It is given back when that dispatch finishes or its session stops or ends; else its lease runs out 51 min from now if it stays quiet. If that session has ended, \`nodrail leases release ${ref} --confirm-ended\` frees it now. Then retry.`,
    );
    expect(
      runLimitGate(
        JSON.stringify({
          hook_event_name: "SessionEnd",
          session_id: "s1",
          cwd,
        }),
        place,
      ),
    ).toEqual({});
    expect(
      runLimitGate(dispatch("s2", "call-2"), place).refusal,
    ).toBeUndefined();
  });

  test("background dispatches fail closed for a denied limit", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const answer = runLimitGate(
      call(cwd, {
        tool_name: "Agent",
        tool_use_id: "call-1",
        tool_input: {
          subagent_type: "worker",
          run_in_background: true,
          prompt: `\`\`\`nodrail-brief\ncustomer_ref: acme\n\`\`\``,
        },
      }),
      { document: compiled.document, connected: false, env: { HOME: cwd } },
    );
    expect(answer.refusal).toContain("background Agent calls");
  });

  test("missing optional group values skip only that dispatch", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true, optional: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: skip
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (
      session_id: string,
      tool_use_id: string,
      prompt: string,
    ) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: { subagent_type: "worker", prompt },
      });
    expect(
      runLimitGate(dispatch("s1", "call-1", "```nodrail-brief\n{}\n```"), place)
        .refusal,
    ).toBeUndefined();
    expect(
      runLimitGate(
        dispatch("s2", "call-2", "```nodrail-brief\ncustomer_ref: acme\n```"),
        place,
      ),
    ).toMatchObject({ dispatchClaims: expect.any(Array) });
    expect(
      runLimitGate(
        dispatch("s3", "call-3", "```nodrail-brief\ncustomer_ref: acme\n```"),
        place,
      ).refusal,
    ).toContain("1 of 1");
  });

  test("one dispatch can claim several limits per brief field atomically", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: First customer dispatches
  id: first
  max_active_runs: 2
  across: project
  per: brief.customer_ref
  missing: deny
- run_limit: Second customer dispatches
  id: second
  max_active_runs: 2
  across: project
  per: brief.customer_ref
  missing: deny
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (session_id: string, tool_use_id: string) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: {
          subagent_type: "worker",
          prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
        },
      });
    expect(
      runLimitGate(dispatch("s1", "call-1"), place).refusal,
    ).toBeUndefined();
    expect(
      runLimitGate(dispatch("s2", "call-2"), place).refusal,
    ).toBeUndefined();
    expect(runLimitGate(dispatch("s3", "call-3"), place).refusal).toContain(
      "2 of 2",
    );
  });

  test("a repeated PreToolUse cannot release an earlier admission claim", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const acceptedEvent = call(cwd, {
      session_id: "s1",
      tool_use_id: "call-1",
      tool_name: "Agent",
      tool_input: {
        subagent_type: "worker",
        prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
      },
    });
    const denied = runLimitGate(acceptedEvent, place);
    expect(denied.dispatchClaims).toHaveLength(1);
    const refusal = runHook(
      acceptedEvent,
      {
        document: compiled.document,
        now: place.now,
        unmatched: "allow",
        accessRefusal: "Team paused this agent.",
        dispatchClaims: denied.dispatchClaims,
      },
      place.env,
    );
    expect(refusal.stdout).toContain("Team paused this agent.");
    expect(refusal.exitCode).toBe(0);
    const first = runLimitGate(acceptedEvent, place);
    expect(first.dispatchClaims).toHaveLength(1);
    const repeated = runLimitGate(acceptedEvent, place);
    expect(repeated).toEqual({});
    runHook(
      acceptedEvent,
      {
        document: compiled.document,
        now: place.now,
        unmatched: "deny",
        dispatchClaims: repeated.dispatchClaims,
      },
      place.env,
    );
    const competing = call(cwd, {
      session_id: "s2",
      tool_use_id: "call-2",
      tool_name: "Agent",
      tool_input: {
        subagent_type: "worker",
        prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
      },
    });
    expect(runLimitGate(competing, place).refusal).toContain("1 of 1");
    runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s2",
        tool_name: "Agent",
        tool_use_id: "call-1",
        cwd,
      }),
      { document: compiled.document, now: place.now, unmatched: "allow" },
      place.env,
    );
    expect(runLimitGate(competing, place).refusal).toContain("1 of 1");
    runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s1",
        tool_name: "Agent",
        tool_use_id: "call-1",
        cwd,
      }),
      { document: compiled.document, now: place.now, unmatched: "allow" },
      place.env,
    );
    expect(runLimitGate(competing, place).refusal).toBeUndefined();
  });

  test("say nothing when connected, without limits, or for an event that isn't a sign of life", () => {
    const cwd = home();
    const env = { HOME: cwd, NODRAIL_ISSUE: "ENG-1" };
    expect(
      runLimitGate(call(cwd), { document: document(), connected: true, env }),
    ).toEqual({});
    const plain = compilePolicies([
      { name: "r.yaml", text: "- required_engine_version: 6\n" },
    ]);
    if (!plain.ok) throw new Error("expected a document");
    expect(
      runLimitGate(call(cwd), {
        document: plain.document,
        connected: false,
        env,
      }),
    ).toEqual({});
    expect(
      runLimitGate(call(cwd, { hook_event_name: "PostToolUse" }), {
        document: document(),
        connected: false,
        env,
      }),
    ).toEqual({});
    expect(
      runLimitGate("not json", { document: document(), connected: false, env }),
    ).toEqual({});
  });

  test("a run named by a session id is never shown to another session", () => {
    const cwd = home();
    const place = {
      document: document(),
      connected: false,
      env: { HOME: cwd, NODRAIL_ISSUE: "ENG-1" },
    };
    expect(runLimitGate(call(cwd), place)).toEqual({});
    const refused = runLimitGate(call(cwd, { session_id: "s2" }), place);
    expect(refused.refusal).toContain(
      "1 of 1 live sessions with key.issue ENG-1 are active in project; the oldest is session ",
    );
    expect(refused.refusal).not.toContain("s1");
    expect(refused.denial).toEqual({
      kind: "run_limit",
      id: "solo",
      active: 1,
      max: 1,
    });
  });

  test("a call with no session can't be counted: denied, or warned of", () => {
    const cwd = home();
    const env = { HOME: cwd, NODRAIL_ISSUE: "ENG-1", NODRAIL_RUN: "r" };
    const unnamed = call(cwd, { session_id: "" });
    expect(
      runLimitGate(unnamed, { document: document(), connected: false, env }),
    ).toMatchObject({
      refusal:
        "Nodrail: run limit solo can't count this call: its run can't be told (it has no session id), so it is blocked.",
    });
    expect(
      runLimitGate(unnamed, {
        document: document("  mode: warn\n"),
        connected: false,
        env,
      }),
    ).toEqual({
      warning:
        "Nodrail: warning: run limit solo can't count this call: its run can't be told (it has no session id). This call goes ahead: the limit only warns.",
    });
  });

  test("a lease that can't be kept blocks the call, saying why", () => {
    const cwd = home();
    // The Nodrail directory is a file: no lease can be written under it.
    const file = join(cwd, "not-a-folder");
    writeFileSync(file, "");
    const answer = runLimitGate(call(cwd), {
      document: document(),
      connected: false,
      env: { HOME: file, NODRAIL_ISSUE: "ENG-1" },
    });
    expect(answer.refusal).toMatch(
      /^Nodrail: run limit solo can't count this call: its lease couldn't be kept \(.+\), so it is blocked\.$/,
    );
  });

  test("a holder whose ledger can't be read still holds the value", () => {
    const cwd = home();
    const ledger = join(cwd, "runs");
    const env = {
      HOME: cwd,
      NODRAIL_ISSUE: "ENG-1",
      NODRAIL_LEDGER: ledger,
      NODRAIL_RUN: "acme/app/one",
    };
    const place = { document: document(), connected: false, env };
    expect(runLimitGate(call(cwd), place)).toEqual({});
    record(ledger, "acme/app/one", {
      type: "run.resumed",
      at: new Date().toISOString(),
      by: "person",
    });
    // A broken ledger line makes the holder's history unreadable.
    const [file] = readdirSync(ledger).filter((name) =>
      name.startsWith("acme-app-one"),
    );
    writeFileSync(join(ledger, file!), "{broken\n");
    expect(
      runLimitGate(call(cwd, { session_id: "s2" }), {
        ...place,
        env: { ...env, NODRAIL_RUN: "acme/app/two" },
      }).refusal,
    ).toContain("run acme/app/one");
  });

  test("SessionEnd without a session, or with nothing held, changes nothing", () => {
    const cwd = home();
    const place = {
      document: document(),
      connected: false,
      env: { HOME: cwd, NODRAIL_ISSUE: "ENG-1" },
    };
    for (const session_id of ["", "s9"])
      expect(
        runLimitGate(
          call(cwd, { hook_event_name: "SessionEnd", session_id }),
          place,
        ),
      ).toEqual({});
  });

  test("the access check's warning and the limits' are said together; a refusal wins", () => {
    expect(withRunLimits({ accessWarning: "one" }, { warning: "two" })).toEqual(
      { accessWarning: "one\ntwo" },
    );
    expect(withRunLimits({}, {})).toEqual({});
    expect(withRunLimits({ accessWarning: "one" }, { refusal: "no" })).toEqual({
      accessWarning: "one",
      accessRefusal: "no",
    });
    const result = { stdout: "", stderr: "x\n", exitCode: 0 };
    expect(withWarning(result, undefined)).toBe(result);
    expect(withWarning(result, "careful").stderr).toBe("x\ncareful\n");
  });
});

/** A project grouped by a brief field, with a worker that declares it and a helper that doesn't. */
function grouped(
  missing: "deny" | "skip" = "deny",
  mode = "",
  helper = "topic: { type: string, max: 80 }",
) {
  const cwd = gitHome();
  const compiled = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
      helper-brief:
        properties:
          ${helper}
    agents:
      worker: { brief: work-brief }
      helper: { brief: helper-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: ${missing}
${mode}`,
    },
  ]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  const at = (minutes: number) =>
    new Date(Date.parse("2026-01-01T00:00:00Z") + minutes * 60_000);
  const place = (minutes = 0) => ({
    document: compiled.document,
    connected: false,
    env: { HOME: cwd },
    now: at(minutes),
  });
  const dispatch = (
    session_id: string,
    tool_use_id: string,
    agent = "worker",
    brief = "customer_ref: acme",
  ) =>
    call(cwd, {
      session_id,
      tool_use_id,
      tool_name: "Agent",
      tool_input: {
        subagent_type: agent,
        prompt: `\`\`\`nodrail-brief\n${brief}\n\`\`\``,
      },
    });
  const event = (hook_event_name: string, session_id: string, more = {}) =>
    JSON.stringify({ hook_event_name, session_id, cwd, ...more });
  const leases = () => join(cwd, ".git", "nodrail", "leases.json");
  /** A dispatch's PostToolUse, as the hook settles it. */
  const outcome = (session_id: string, tool_use_id: string) =>
    runHook(
      event("PostToolUse", session_id, { tool_name: "Agent", tool_use_id }),
      { document: compiled.document, now: place().now, unmatched: "allow" },
      place().env,
    );
  return { place, dispatch, event, leases, outcome };
}

describe("dispatch leases end with the turn that took them", () => {
  test("a dispatch rejected at the permission prompt is given back at its session's Stop", () => {
    const { place, dispatch, event } = grouped();
    // PreToolUse claims; the person rejects the call, so no PostToolUse comes.
    expect(runLimitGate(dispatch("s1", "call-1"), place()).refusal).toBe(
      undefined,
    );
    expect(runLimitGate(dispatch("s2", "call-2"), place()).refusal).toContain(
      "1 of 1",
    );
    expect(runLimitGate(event("Stop", "s1"), place(1))).toEqual({});
    expect(runLimitGate(dispatch("s2", "call-2"), place(1)).refusal).toBe(
      undefined,
    );
  });

  test("another session's Stop gives back nothing", () => {
    const { place, dispatch, event } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    runLimitGate(event("Stop", "s3"), place(1));
    expect(runLimitGate(dispatch("s2", "call-2"), place(1)).refusal).toContain(
      "1 of 1",
    );
  });

  test("a Stop that carries agent_id is a subagent's, and gives back nothing", () => {
    const { place, dispatch, event } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    runLimitGate(event("Stop", "s1", { agent_id: "agent-7" }), place(1));
    expect(runLimitGate(dispatch("s2", "call-2"), place(1)).refusal).toContain(
      "1 of 1",
    );
  });

  test("a dispatch silent for one long tool call keeps its place; an interrupted one is given back at the next prompt", () => {
    const { place, dispatch, event } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    // No sign of life for 45 minutes: one long tool call in the subagent.
    expect(runLimitGate(dispatch("s2", "call-2"), place(45)).refusal).toContain(
      "1 of 1",
    );
    // Interrupted with Esc: no outcome and no Stop. The person types again.
    runLimitGate(event("UserPromptSubmit", "s1"), place(46));
    expect(runLimitGate(dispatch("s2", "call-2"), place(46)).refusal).toBe(
      undefined,
    );
    // The session's own next dispatch isn't refused by the one it lost.
    runLimitGate(event("UserPromptSubmit", "s2"), place(47));
    expect(runLimitGate(dispatch("s2", "call-3"), place(47)).refusal).toBe(
      undefined,
    );
  });

  test("a crashed session's dispatch expires an hour after its last sign of life", () => {
    const { place, dispatch, leases } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    expect(runLimitGate(dispatch("s2", "call-2"), place(59)).refusal).toContain(
      "1 of 1",
    );
    expect(runLimitGate(dispatch("s2", "call-2"), place(60))).toMatchObject({
      dispatchClaims: expect.any(Array),
    });
    // The expired lease is gone from the file, and only the new one stays.
    expect(
      (JSON.parse(readFileSync(leases(), "utf8")) as { leases: unknown[] })
        .leases,
    ).toHaveLength(1);
  });

  test("a resumed session gives back what its earlier process held", () => {
    const { place, dispatch, event } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    runLimitGate(event("SessionStart", "s1", { source: "compact" }), place(1));
    expect(runLimitGate(dispatch("s2", "call-2"), place(1)).refusal).toContain(
      "1 of 1",
    );
    runLimitGate(event("SessionStart", "s1", { source: "resume" }), place(2));
    expect(runLimitGate(dispatch("s2", "call-2"), place(2)).refusal).toBe(
      undefined,
    );
  });

  test("an outcome that finds the lease busy tries again", () => {
    const { place, dispatch, leases, outcome } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    // A lock its dead holder left 23 s ago: busy for the first try, taken
    // back as stale (after 30 s) during the second.
    const lock = `${leases()}.lock`;
    writeFileSync(lock, "");
    const left = new Date(Date.now() - 23_000);
    utimesSync(lock, left, left);
    const result = outcome("s1", "call-1");
    expect(result.stderr).toBe("");
    expect(runLimitGate(dispatch("s2", "call-2"), place()).refusal).toBe(
      undefined,
    );
  }, 30_000);

  test("an outcome that never gets the lease says so, and its Stop gives it back", () => {
    const { place, dispatch, event, leases, outcome } = grouped();
    runLimitGate(dispatch("s1", "call-1"), place());
    // A lock held by a live hook for longer than every try.
    writeFileSync(`${leases()}.lock`, "");
    const result = outcome("s1", "call-1");
    expect(result.stderr).toContain("a run limit lease couldn't be given back");
    expect(result.stderr).toContain("it stays counted until it runs out");
    rmSync(`${leases()}.lock`);
    runLimitGate(event("Stop", "s1"), place(1));
    expect(runLimitGate(dispatch("s2", "call-2"), place(1)).refusal).toBe(
      undefined,
    );
  }, 30_000);
});

describe("agents whose brief doesn't declare the grouped field", () => {
  test("missing: skip lets their dispatches go uncounted", () => {
    const { place, dispatch } = grouped("skip");
    expect(
      runLimitGate(dispatch("s1", "call-1", "helper", "topic: docs"), place()),
    ).toEqual({});
    expect(
      runLimitGate(dispatch("s2", "call-2", "helper", "topic: docs"), place()),
    ).toEqual({});
    // An agent with no declared brief at all is skipped too.
    expect(
      runLimitGate(dispatch("s3", "call-3", "general-purpose", ""), place()),
    ).toEqual({});
  });

  test("missing: skip counts a brief that declares the field as one it can't count as not declaring it", () => {
    for (const declared of [
      "customer_ref: { type: string, max: 80 }",
      "customer_ref: { type: string, max: 80, classification: pii }",
    ]) {
      const { place, dispatch } = grouped("skip", "", declared);
      for (const session of ["s1", "s2"])
        expect(
          runLimitGate(
            dispatch(
              session,
              `call-${session}`,
              "helper",
              "customer_ref: acme",
            ),
            place(),
          ),
        ).toEqual({});
    }
  });

  test("missing: deny refuses them, naming the brief", () => {
    const { place, dispatch } = grouped("deny");
    expect(
      runLimitGate(dispatch("s1", "call-1", "helper", "topic: docs"), place())
        .refusal,
    ).toBe(
      "Nodrail: run limit one-per-customer can't count this call: helper's brief doesn't declare customer_ref, so it is blocked.",
    );
  });
});
