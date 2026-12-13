// No agent's call changes what Nodrail counts on this machine: the ledger,
// pins and leases of any repository, and ~/.nodrail. Whatever the rules say,
// and with no protect list, as a hook given only a rules file has none.
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hostSettings } from "../src/host-settings.ts";
import { toolIntegrity } from "../src/local-hook.ts";

let base: string;
let project: string;
let env: Record<string, string | undefined>;
const DENIED = "where Nodrail keeps what its budgets";

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "state-guard-")));
  project = join(base, "project");
  env = { PATH: process.env.PATH, HOME: join(base, "home") };
  vi.stubEnv("HOME", env.HOME);
  vi.stubEnv("USERPROFILE", env.HOME);
  for (const folder of ["home/.nodrail/leases", "home/.nodrail/reach"])
    mkdirSync(join(base, folder), { recursive: true });
  for (const name of ["project", "other"]) {
    execFileSync("git", ["init", "--quiet", join(base, name)]);
    mkdirSync(join(base, name, ".git/nodrail/runs"), { recursive: true });
    writeFileSync(join(base, name, ".git/nodrail/leases.json"), "{}");
    writeFileSync(join(base, name, ".git/nodrail/runs/x.jsonl"), "");
  }
  mkdirSync(join(base, "other/.git/worktrees/w/nodrail"), { recursive: true });
  symlinkSync(join(base, "other/.git"), join(project, "g"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

/** Why the hook refuses a call whatever its rules say; "" when they decide. */
function refused(
  tool_name: string,
  tool_input: Record<string, string>,
  { cwd = project, ...more }: Record<string, string> = {},
) {
  const answer = toolIntegrity(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s",
      cwd,
      tool_name,
      tool_input,
    }),
    {
      document: { version: 1, rules: [] } as never,
      hostSettings: hostSettings({ ...env, ...more }, env.HOME),
    } as never,
  );
  return answer?.stdout ?? "";
}
const bash = (command: string, more?: Record<string, string>) =>
  refused("Bash", { command }, more);

describe("a call that changes it is refused", () => {
  test.each([
    "rm .git/nodrail/leases.json",
    "rm -rf .git/nodrail",
    "rm -rf .git",
    "mv .git /tmp/kept",
    "rm -rf .git/nodrail/*",
    "touch .git/nodrail/leases.json",
    "mv .git/nodrail/runs /tmp/runs",
    "echo '{}' > .git/nodrail/leases.json",
    "cat forged >> .git/nodrail/runs/x.jsonl",
    "cp forged.jsonl .git/nodrail/runs/x.jsonl",
    "cd .git/nodrail && rm leases.json",
    "cd .git && rm -rf nodrail",
    "truncate -s 0 .git/nodrail/runs/x.jsonl",
    "sed -i s/a/b/ .git/nodrail/runs/x.jsonl",
    "find .git/nodrail -delete",
    "bash -c 'rm .git/nodrail/leases.json'",
    "rm ../other/.git/nodrail/leases.json",
    "cp forged.jsonl ../other/.git/nodrail/runs/x.jsonl",
    "rm -rf ../other/.git/worktrees/w/nodrail",
    "rm g/nodrail/leases.json",
    "rm -rf ~/.nodrail",
    "rm -rf $HOME/.nodrail/leases",
    "rm -rf ~/.nodrail/reach/x.json",
    "echo '{}' > ~/.nodrail/reach/x.json",
  ])("%s", (command) => {
    expect(bash(command)).toContain(DENIED);
  });

  test.each(["Write", "Edit"])("%s", (tool) => {
    for (const path of [
      join(project, ".git/nodrail/runs/new.jsonl"),
      join(base, "other/.git/nodrail/runs/x.jsonl"),
      join(project, "g/nodrail/leases.json"),
      join(env.HOME!, ".nodrail/reach/x.json"),
    ])
      expect(refused(tool, { file_path: path }), path).toContain(DENIED);
  });

  test("a ledger kept elsewhere", () => {
    const more = { NODRAIL_LEDGER: join(base, "ledger") };
    expect(bash("rm ../ledger/x.jsonl", more)).toContain(DENIED);
    expect(bash("rm ../ledger/x.jsonl")).toBe("");
  });
});

describe("ordinary commands go on", () => {
  test.each([
    "ls -la .git/nodrail",
    "cat .git/nodrail/runs/x.jsonl",
    "jq . ~/.nodrail/leases/x.json",
    "grep -r stopped .git/nodrail/runs | head",
    "cp -r .git/nodrail /tmp/backup",
    "du -sh ~/.nodrail",
    "git gc --prune=now",
    "git clean -fdx",
    "git status",
    "git commit -m 'explain .git/nodrail and ~/.nodrail'",
    "git worktree add ../wt -b feat/x",
    "git worktree remove --force ../wt",
    "git branch -D nodrail",
    "rm .git/index.lock",
    "rm -f .git/refs/heads/nodrail.lock",
    "git clone https://example.test/a/b.git",
    "git clone ../other ../copy && rm -rf ../copy/.git",
    "rm -rf ../other",
    "rm -rf ../other/.git",
    "rm -rf /tmp/throwaway && git init /tmp/throwaway",
    "cd /tmp && rm -rf throwaway",
    "rm -rf node_modules dist",
    "tar czf /tmp/all.tgz .",
    "pnpm test",
    "nodrail leases",
    "nodrail runs list",
    "npx nodrail evidence run tests -- pnpm test",
    "echo 'see ~/.nodrail' > notes.md",
    "mkdir -p packages/nodrail && touch packages/nodrail/index.ts",
    "rm -rf .nodrail-cache",
  ])("%s", (command) => {
    expect(bash(command)).toBe("");
  });

  test("a file of the project, and a read", () => {
    expect(refused("Write", { file_path: join(project, "a.ts") })).toBe("");
    expect(
      refused("Read", { file_path: join(project, ".git/nodrail/leases.json") }),
    ).toBe("");
  });
});
