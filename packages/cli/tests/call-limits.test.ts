// Run limits that count calls (engine level 12) in the CLI: apply installs
// the outcome and turn hooks that give a call's place back, a connected
// project waits only for slots its control plane counts, Codex is said to keep the
// place of some calls, and no control plane is given one it doesn't count.
import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { COORDINATION_NEEDS_CONNECTION } from "@nodrail/sdk";
import {
  accountablePlan,
  effectiveDocument,
} from "../src/setup/accountable.ts";
import { unservedFeature } from "../src/setup/connect-features.ts";
import { codexCallNotes } from "../src/setup/host-losses.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const HEAVY = `- required_engine_version: 12
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: Two heavy suites at a time
  id: heavy
  max_active_runs: 2
  count: calls
  command: { prefix: ./heavy.sh }
`;

describe("a run limit that counts calls", () => {
  test("applies locally with the outcome and turn hooks that give a place back, and locks engine 12", async () => {
    const p = await locked({ ...RESOURCES, "policies/base.yaml": HEAVY });
    const plan = await p.run("plan");
    expect(plan.out).not.toContain(COORDINATION_NEEDS_CONNECTION);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const settings = JSON.parse(p.read(".claude/settings.json")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const event of [
      "PostToolUse",
      "PostToolUseFailure",
      "Stop",
      "SessionEnd",
    ])
      expect(
        settings.hooks[event]?.some(({ hooks }) =>
          hooks.some(({ command }) => command.includes("policy hook")),
        ),
        event,
      ).toBe(true);
    expect(p.read("nodrail.lock.yaml")).toMatch(/engine: 12\b/);
  });

  const problems = (effective: string, connected?: "cloud" | "local") =>
    accountablePlan({
      effective,
      guard: { active: true, detail: "" },
      cloud: false,
      connected,
    }).problems;
  const across = (scope: string, rest = "") =>
    HEAVY.replace(
      "  count: calls\n",
      `  count: calls\n  across: ${scope}\n${rest}`,
    );

  test("is no problem in a connected project, whatever it counts across", () => {
    expect(problems(HEAVY)).toEqual([]);
    expect(problems(HEAVY, "local")).toEqual([]);
    for (const scope of ["project", "environment", "machine"])
      expect(problems(across(scope), "cloud")).toEqual([]);
  });

  test("across an environment needs a control plane, and says it denies only its own calls", () => {
    expect(problems(across("environment"), "local")).toEqual([
      `Run limit heavy: ${COORDINATION_NEEDS_CONNECTION}; the hook would deny every call it matches.`,
    ]);
  });

  test("waits in a connected project only for a slot the control plane counts", () => {
    const waits = (scope: string) =>
      across(scope, "  wait: 5\n").replace("version: 12", "version: 13");
    for (const scope of ["project", "environment"])
      expect(problems(waits(scope), "cloud")).toEqual([]);
    expect(problems(waits("machine"), "local")).toEqual([]);
    expect(problems(waits("machine"), "cloud")).toEqual([
      expect.stringContaining("only a limit the control plane counts can wait"),
    ]);
  });

  test("a key the control plane never sees is a problem only where it counts", () => {
    const perIssue = (scope: string) =>
      `${across(scope, "  per: key.issue\n")}- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }
`;
    expect(problems(perIssue("machine"), "cloud")).toEqual([]);
    expect(problems(perIssue("project"), "cloud")[0]).toContain(
      "which stays on this machine",
    );
  });

  test("releasing a place no lease here holds says where it is, and how it frees", async () => {
    const p = await locked({ ...RESOURCES, "policies/base.yaml": HEAVY });
    spawnSync("git", ["init", "-q"], { cwd: p.cwd });
    const said = await p.run("leases", "release", "one", "--confirm-ended");
    expect(said.out).toContain("counted by its control plane, not here");
    expect(said.out).toContain("stop its run in the console");
  });

  test("Codex is said to keep the place of a call whose end it doesn't report", () => {
    expect(codexCallNotes(effectiveDocument(HEAVY))).toEqual([
      "Run limit heavy counts calls. On Codex, a call that is rejected, interrupted or can't start, or a command still running when its turn ends, keeps its place for 10 minutes from its start, unless the agent waits for the command to finish.",
    ]);
  });

  test("no control plane is given one it doesn't count", async () => {
    const said = await unservedFeature(HEAVY, async () => ({
      features: ["gate.query"],
    }));
    expect(said).toContain("limit.calls");
    expect(
      await unservedFeature(HEAVY, async () => ({ features: ["limit.calls"] })),
    ).toBeNull();
  });
});
