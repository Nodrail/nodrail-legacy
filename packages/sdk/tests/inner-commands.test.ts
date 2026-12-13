// A deny, a gate and a limit on how a command starts also hold where it is
// run by another command on the line.
import { describe, expect, test } from "vitest";
import { describeToolCall } from "../src/actions.ts";
import { judgeToolCall } from "../src/local-hook.ts";
import { compilePolicies } from "../src/yaml.ts";

const compiled = compilePolicies([
  {
    name: "r.yaml",
    text: "- rule: No push\n  command: { prefix: git push }\n  effect: deny\n",
  },
]);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
const { document } = compiled;

const denied = (command: string) =>
  judgeToolCall(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s",
      cwd: "/work",
      tool_name: "Bash",
      tool_input: { command },
    }),
    { document, now: new Date(), unmatched: "allow" } as never,
  ).result.stdout.includes('"deny"');

describe("a command inside another", () => {
  test.each([
    "bash -c 'git push'",
    'bash -lc "git push -u origin x"',
    "sh -c 'cd a && git push'",
    "FOO=1 /bin/zsh -c 'git push'",
    "sudo bash -c 'git push'",
    `bash -c "sh -c 'git push'"`,
    "eval 'git push'",
    "eval git push",
    "echo $(git push)",
    'echo "pushed: $(git push 2>&1)"',
    "X=$(git push)",
    "echo `git push`",
    "cat <(git push)",
    "echo $(echo $(git push))",
    "sudo git push",
    "sudo -u bob git push",
    "env X=1 git push",
    "env -i PATH=/bin git push",
    "command git push",
    "exec git push",
    "nohup git push &",
    "timeout 30s git push",
    "nice -n 5 git push",
    "echo origin | xargs git push",
    "xargs -n 1 git push",
  ])("%s", (command) => {
    expect(denied(command)).toBe(true);
  });

  test.each([
    "bash -c 'git status'",
    "bash scripts/release.sh",
    "bash -c 'echo \"git push\"'",
    "echo 'run $(git push) yourself'",
    'echo "run \\$(git push) yourself"',
    "git commit -m \"$(cat <<'EOF'\nExplain git push\ngit push\nEOF\n)\"",
    "sudo apt install git",
    "xargs grep -l 'git push'",
    "command -v git",
    "git log --grep 'git push'",
    "for f in $(git ls-files); do wc -l $f; done",
    "env | sort",
    "time pnpm test",
  ])("not in: %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  test("a secret in it stays hidden", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const action = describeToolCall(
      "Bash",
      { command: `bash -c 'git push --token ${secret}'` },
      "/work",
    );
    expect(JSON.stringify(action)).not.toContain(secret);
  });

  test("many lines inside lines are read in a moment", () => {
    const started = Date.now();
    for (const line of [
      "env ".repeat(10_000) + "git push",
      "echo " + "$(".repeat(5_000) + "git push" + ")".repeat(5_000),
      "echo " + "$(echo a) ".repeat(8_000),
      "echo " + "`".repeat(20_001),
      "sudo -a ".repeat(5_000) + "git push",
    ])
      denied(line);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
