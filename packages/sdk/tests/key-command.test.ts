// What a gate that reads a key from the branch asks of the command it covers:
// that it runs on the branch, and in the folder, the key was read in.
import { describe, expect, test } from "vitest";
import { commandProblem } from "../src/key-command";

const CWD = "/work/app";
const BRANCH = "branch:([A-Z][A-Z0-9]+-\\d+)";

/** Why the command is refused, as a whole or as the parts of a chain. */
const problem = (
  command: string,
  {
    covered = null,
    from = [BRANCH],
  }: {
    covered?: { parts: string[]; covered: number[] } | null;
    from?: string[];
  } = {},
) =>
  commandProblem(
    {
      name: "issue",
      declaration: { from },
      pinned: { value: "ENG-1", source: BRANCH },
    },
    { command, cwd: CWD, covered },
  );

describe("a command a gate on a branch's key covers", () => {
  test.each([
    "git switch ENG-1-b && git push",
    "git switch - ; git push",
    "git checkout main && git push",
    "git checkout -b topic && git push",
    "git branch -m topic && git push",
    "git -c core.pager=cat switch main && git push",
    "git symbolic-ref HEAD refs/heads/topic && git push",
    "git rebase main topic && git push",
    "git stash branch topic && git push",
    "gh pr checkout 12 && git push",
    "bash -c 'git switch main && git push'",
    "for b in a b; do git push; git switch main; done",
  ])("%s changes the branch first", (command) => {
    expect(problem(command)).toContain("changes branch before");
  });

  test.each([
    "cd ../other && git push",
    "cd && git push",
    "pushd /work/other; git push",
    "(cd ../other && git push)",
    "out=$(cd ../other && git push)",
    'bash -c "cd ../other; git push"',
  ])("%s changes the folder first", (command) => {
    expect(problem(command)).toContain("changes folder before");
  });

  test.each([
    "git -C ../other push",
    "git --git-dir=../other/.git push",
    "git --work-tree ../other push",
    "GIT_DIR=../other/.git git push",
    "export GIT_WORK_TREE=../other; git push",
    "env GIT_DIR=../other/.git gh pr create",
    "env -C ../other git push",
  ])("%s points git elsewhere", (command) => {
    expect(problem(command)).toContain("points git at another folder");
  });

  test.each([
    "git push origin ENG-2",
    "git push origin HEAD:ENG-2",
    "git push origin +HEAD:refs/heads/feat/ENG-2-login",
    "git push origin ENG-1:ENG-2",
    "git push origin 'ENG-2'",
    "gh pr create --head=feat/ENG-2",
    "b=ENG-2; git push origin $b",
  ])("%s names another issue", (command) => {
    const covered = command.startsWith("b=")
      ? { parts: command.split("; "), covered: [1] }
      : null;
    expect(problem(command, { covered })).toContain("names ENG-2");
  });

  test.each([
    "git push",
    "git push --force-with-lease origin ENG-1",
    "git push origin feat/ENG-1-login",
    "git push && git switch main",
    "git push; cd ..",
    `cd ${CWD} && git push`,
    "cd . && git push",
    `git -C ${CWD} push`,
    "git checkout -- src && git push",
    "git checkout HEAD~1 -- a.ts b.ts && git push",
    "git checkout . && git push",
    "git rebase origin/main && git push --force-with-lease",
    "git rebase --onto main topic && git push",
    "git branch topic && git push",
    'gh pr create --title "ENG-1: follow-up to ENG-2"',
    'gh pr create --title="ENG-1: follow-up to ENG-2"',
    "gh pr create --body-file - <<'EOF'\nFollows ENG-2\ncd ../other\nEOF",
    "gh pr create --body \"$(cat <<'EOF'\nFollows ENG-2\nEOF\n)\"",
  ])("%s runs", (command) => {
    expect(problem(command)).toBeNull();
  });

  test("only what comes before the covered part, and its own words, count", () => {
    const parts = ["git push", "git switch ENG-2"];
    const chain = parts.join(" && ");
    expect(problem(chain, { covered: { parts, covered: [0] } })).toBeNull();
    const log = ["git log ENG-2", "git push"];
    expect(
      problem(log.join("; "), { covered: { parts: log, covered: [1] } }),
    ).toBeNull();
  });

  test("a key no branch gives asks nothing of the command", () => {
    expect(
      problem("git switch ENG-2 && git push", { from: ["env:ISSUE"] }),
    ).toBeNull();
  });
});
