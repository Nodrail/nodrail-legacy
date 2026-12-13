// The access check names the call's run so the control plane can say it is
// stopped. A run key that can't be computed is not "no run": asked without
// it, a stopped run's calls would go ahead, so the call is blocked instead.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { accessChecks } from "../src/hook-access.ts";
import type { HookConnection } from "../src/hook-connection.ts";
import * as runKeys from "../src/run-key.ts";

vi.mock("../src/run-key.ts", { spy: true });

const cloud = {
  decide: "cloud",
  enforce: "on",
  url: "https://nodrail.example",
  lock: "../nodrail.lock.yaml",
  workspace: "test",
  environment: "dev",
  policy_digest: "a".repeat(64),
  workspace_revision: "b".repeat(64),
} satisfies HookConnection;

function check(send: typeof fetch) {
  return accessChecks(
    {
      url: cloud.url,
      token: "fixture",
      workspaceRevision: cloud.workspace_revision,
      fetch: send,
    },
    cloud,
    "entry",
  );
}

const stdin = JSON.stringify({ cwd: "/work", session_id: "s-1" });

describe("the call's run in the access check", () => {
  test("a run key git can't compute blocks the call, and nothing is asked", async () => {
    vi.mocked(runKeys.callRun).mockImplementationOnce(() => {
      throw new Error("git didn't answer within 5 s");
    });
    const send = vi.fn<typeof fetch>();
    expect(await check(send)(stdin)).toEqual({
      accessRefusal:
        "Nodrail: the run for this call couldn't be named (git didn't answer within 5 s), so whether it is stopped is unknown and this call is blocked.",
    });
    expect(send).not.toHaveBeenCalled();
  });

  test("no run is asked without one, and a run is asked by its key", async () => {
    const asked: (string | null)[] = [];
    const send: typeof fetch = async (url, init) => {
      asked.push(new URL(new Request(url, init).url).searchParams.get("run"));
      return Response.json({
        agent: "worker",
        paused: false,
        workspace: cloud.workspace,
        environment: cloud.environment,
        project_id: null,
      });
    };
    vi.mocked(runKeys.callRun).mockImplementationOnce(() => null);
    expect(await check(send)(stdin)).toEqual({ caller: "worker" });
    vi.mocked(runKeys.callRun).mockImplementationOnce(() => "acme/feature");
    expect(await check(send)(stdin)).toEqual({ caller: "worker" });
    expect(asked).toEqual([null, "acme/feature"]);
  });

  test("only the run's shared keys go along, as key.<name>", async () => {
    const asked: Record<string, string>[] = [];
    const send: typeof fetch = async (url, init) => {
      const query = new URL(new Request(url, init).url).searchParams;
      asked.push(
        Object.fromEntries(
          [...query].filter(([name]) => name.startsWith("key.")),
        ),
      );
      return Response.json({
        agent: "worker",
        paused: false,
        workspace: cloud.workspace,
        environment: cloud.environment,
        project_id: null,
      });
    };
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-access-keys-"));
    const issue = {
      from: ["env:NODRAIL_ISSUE", "branch:([A-Z]+-\\d+)"],
      share: "cloud" as const,
    };
    const ask = (env: Record<string, string>, keys = {}) =>
      accessChecks(
        {
          url: cloud.url,
          token: "fixture",
          workspaceRevision: cloud.workspace_revision,
          fetch: send,
        },
        cloud,
        "entry",
        { env: { NODRAIL_LEDGER: ledger, ...env }, keys },
      )(stdin);
    vi.mocked(runKeys.callRun).mockImplementation(() => "acme/feature");
    vi.mocked(runKeys.currentBranch).mockImplementation(() => "feat/ENG-6");
    try {
      await ask({ NODRAIL_ISSUE: "ENG-5" }, { issue });
      await ask({ NODRAIL_ISSUE: "not an issue" }, { issue });
      await ask(
        { NODRAIL_TEAM: "pay" },
        {
          issue,
          team: { from: ["env:NODRAIL_TEAM"] },
        },
      );
      await ask(
        { NODRAIL_ISSUE: "ENG-5" },
        { issue: { ...issue, share: "local" } },
      );
      await ask({ NODRAIL_ISSUE: "ENG-5" });
    } finally {
      vi.mocked(runKeys.callRun).mockRestore();
      vi.mocked(runKeys.currentBranch).mockRestore();
    }
    expect(asked).toEqual([
      { "key.issue": "ENG-5" },
      { "key.issue": "ENG-6" },
      { "key.issue": "ENG-6" },
      {},
      {},
    ]);
  });
});
