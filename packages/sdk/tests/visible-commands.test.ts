// What a command judged whole still shows: one holding a secret, with an
// assignment in front, too long to show, or with an argument that runs
// something. It may only make the answer stricter: a deny, a gate, a limit or
// a budget holds on its visible start, an allow never does, and nothing
// hidden is shown by it.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { describeToolCall } from "../src/actions.ts";
import { covers, type BudgetCall } from "../src/budget-ledger.ts";
import { evaluate, type EvaluatedRule } from "../src/evaluator.ts";
import { runLimitGate } from "../src/hook-run-limit.ts";
import { decideToolCall } from "../src/local-hook.ts";
import { compilePolicies } from "../src/yaml.ts";
import { cli } from "./run-cli.ts";

const SECRET = "hunter2Secret";
const compiled = (text: string) => {
  const result = compilePolicies([{ name: "rules.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
};
const now = new Date("2026-12-12T10:00:00Z");
const event = (command: string, fields: object = {}) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "s1",
    tool_use_id: "t1",
    cwd: tmpdir(),
    tool_name: "Bash",
    tool_input: { command },
    ...fields,
  });

const DENY = `- rule: No push
  command: { prefix: git push }
  effect: deny
`;
const ALLOW = DENY.replace("deny", "allow");

/** Lines whose start is `git push`, each judged whole for another reason. */
const pushes = [
  `git push --token ${SECRET}`,
  `git push --token=${SECRET}`,
  `g"i"t 'push' --token ${SECRET}`,
  `TOKEN=${SECRET} git push`,
  `A=b TOKEN='${SECRET} x' git push origin`,
  `nohup git push --token ${SECRET}`,
  `ls && git push --token ${SECRET}`,
  `TOKEN=${SECRET}; git push`,
  `echo --token ${SECRET} | git push`,
  `curl -H 'Authorization: Bearer ${SECRET}' u && git push`,
  // Judged whole with no secret in them.
  "FOO=bar git push",
  "git push -u origin main",
  "git push --receive-pack=x",
  "git push origin .env",
  `git push ${"a ".repeat(20_000)}`,
  `git push origin $BRANCH`,
  `git push --token ${SECRET} $X`,
  `git push "$(git remote)" main`,
  `BRANCH=$(git branch --show-current) git push`,
  "git push > log 2>&1",
  "2>/dev/null git push",
  "git push &",
  "sleep 1 & git push",
  "(cd x && git push)",
  "{ git push; }",
  "if git push; then echo ok; fi",
  "! git push",
  "git \\\n  push",
  "g\\it push",
  "/usr/bin/git push",
  "ls && /opt/homebrew/bin/git push",
  "echo $X && git push",
  "cat > notes <<'EOF'\nit's text\nEOF\ngit push",
  // One long command hides none after it.
  `echo a --token ${SECRET} ; git push`,
  `echo ${"a ".repeat(2100)}--token ${SECRET} ; git push`,
  `echo ${"a".repeat(4200)} --token ${SECRET} && git push`,
  `echo ${"a ".repeat(30_000)} ; git push`,
  `${"echo a; ".repeat(150)}git push`,
  // Past what is shown, any command may be there.
  `${`echo ${"a".repeat(3000)} $X; `.repeat(9)}git push`,
  `${"true $X; ".repeat(400)}git push`,
];

describe("a command's visible start", () => {
  test.each(pushes)("a deny holds, and an allow never does: %s", (line) => {
    const judged = (rules: string, unmatched: "allow" | "deny") =>
      decideToolCall(event(line), {
        document: compiled(rules),
        unmatched,
        now,
      });
    const denied = judged(DENY, "allow");
    expect(denied.stdout).toContain('"deny"');
    expect(denied.stdout).toContain("no-push");
    expect(judged(ALLOW, "deny").stdout).toContain('"deny"');
  });

  test.each([
    "git pushx",
    "git status -u",
    "echo git push",
    `echo --token ${SECRET}`,
    `TOKEN=${SECRET} git status`,
    // Documented as judged whole: their start doesn't say what runs.
    `git -C x push --token ${SECRET}`,
    // Text, not commands.
    `git commit -m "$(cat <<'EOF'\nDon't\ngit push\nEOF\n)"`,
    "cat > notes <<EOF\ngit push\nEOF",
    "cat <<-'A' <<B\ngit push\n\tA\ngit push\nB\nls $X",
    'echo "a; git push" $X',
    "echo 'x\ngit push' $X",
    "ls $X # then git push",
    `cat > notes <<'EOF'\n${"git push\n".repeat(4000)}EOF`,
  ])("a deny on another start says nothing of it: %s", (line) => {
    const { stdout, exitCode } = decideToolCall(event(line), {
      document: compiled(DENY),
      unmatched: "allow",
      now,
    });
    expect([stdout, exitCode]).toEqual(["", 0]);
  });

  test("a word condition reads the visible words, and holds when some are cut", () => {
    const rule: EvaluatedRule = {
      logicalRuleId: "no-force",
      agentId: null,
      installationId: null,
      toolKey: "shell",
      operationKey: "command.run",
      effect: "deny",
      resource: { kind: "command", match: "prefix", value: "git push " },
      conditions: [{ field: "words", op: "contains", value: "--force" }],
      expiresAt: null,
    };
    const outcome = (command: string) => {
      const action = describeToolCall("Bash", { command })!;
      return evaluate(
        {
          agentId: "a",
          installationId: "i",
          toolKey: action.tool,
          operationKey: action.operation,
          resourceKind: action.resource.kind,
          resourceId: action.resource.id,
          params: action.params,
        },
        [rule],
        now,
      ).outcome;
    };
    expect(outcome(`git push --force --token ${SECRET}`)).toBe("deny");
    expect(outcome(`git push --token ${SECRET}`)).toBe("none");
    expect(outcome(`git push ${"a ".repeat(5000)} --force`)).toBe("deny");
  });

  test("a limit that counts calls counts it", () => {
    const document = compiled(`- required_engine_version: 12
- run_limit: One push
  id: one-push
  max_active_runs: 1
  count: calls
  command: { prefix: git push }
`);
    const root = folder();
    const ask = (session_id: string, command: string) =>
      runLimitGate(
        event(command, { session_id, tool_use_id: session_id, cwd: root }),
        {
          document,
          connected: false,
          env: { HOME: root },
          now,
        },
      );
    expect(ask("a", `git push --token ${SECRET}`).refusal).toBeUndefined();
    expect(ask("b", `TOKEN=${SECRET} git push`).refusal).toContain("one-push");
    // Too many commands to show them all: a push may be among them.
    expect(ask("c", `${"true $X; ".repeat(400)}git push`).refusal).toContain(
      "one-push",
    );
    expect(ask("d", "true $X; git status").refusal).toBeUndefined();
    expect(written(root)).not.toContain(SECRET);
  });

  test("a budget on commands counts one judged whole", () => {
    const { operation } = describeToolCall("Bash", { command: pushes[0] })!;
    const budget = {
      agent: null,
      measure: { kind: "count", tool: "shell", operation: "command.run" },
    } as Parameters<typeof covers>[0];
    const call: BudgetCall = { tool: "shell", operation, values: null };
    expect(covers(budget, call, "main")).toBe(true);
    // `FOO=1 git status` and `git status; true` are commands too.
    const whole = { ...call, operation: "command.compound" };
    expect(covers(budget, whole, "main")).toBe(true);
  });

  test.each([
    // A comment, left out of the commands, is what says the word is one.
    ["", `API_KEY=${SECRET} # ' git push --token \n '${SECRET} b'`],
    [
      "past where the line is cut",
      `: ${"a ".repeat(9000)}\n# ' --token \n '${SECRET} b'`,
    ],
  ])("a word the line hides stays hidden %s", (_where, line) => {
    const action = describeToolCall("Bash", { command: line });
    expect(action?.params.visible_commands).toBeDefined();
    expect(JSON.stringify(action)).not.toContain(SECRET);
  });

  test.each([
    `cat > n <<'EOF'\nit's git\n${"word\n".repeat(4000)}EOF\ngit push`,
    `# it's git\n# ${"word ".repeat(4000)}\ngit push`,
    `echo git ${"a ".repeat(9000)}; (git push)`,
    `# ' --token \n 'git' push`,
  ])("a deny holds on a word it hides or can't read (%#)", (line) => {
    const decided = decideToolCall(event(line), {
      document: compiled(DENY),
      unmatched: "allow",
      now,
    });
    expect(decided.stdout).toContain('"deny"');
  });

  test("a command missing from the readable display keeps the gate conservative", () => {
    const line = `cat > n <<'EOF'\nit's git\n${"word\n".repeat(4000)}EOF\nnpm test`;
    const decided = decideToolCall(event(line), {
      document: compiled(DENY),
      unmatched: "allow",
      now,
    });
    expect(decided.stdout).toContain("can't be checked in full");
  });

  test("a gate holds on it, and neither the ledger nor the answer says the secret", async () => {
    const root = folder();
    const rules = join(root, "rules.yaml");
    writeFileSync(
      rules,
      `- required_engine_version: 6
- gate: QA before a push
  id: qa
  command: { prefix: git push }
  requires:
    - { agent: qa, verdict: pass }
  otherwise: deny
`,
    );
    for (const line of pushes) {
      const { stdout, stderr } = await cli(
        ["hook", rules, "--unmatched", "allow"],
        event(line, { cwd: root }),
      );
      expect(stdout, line.slice(0, 60)).toContain("qa");
      expect(stdout + stderr).not.toContain(SECRET);
    }
    expect(written(root)).not.toContain(SECRET);
  });
});

/** A repository of its own. */
function folder() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-visible-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  spawnSync("git", ["init", "--quiet", "-b", "work"], { cwd: root });
  return root;
}

/** Everything Nodrail keeps for the repository, as text. */
function written(root: string) {
  const at = join(root, ".git", "nodrail");
  return readdirSync(at, { recursive: true, encoding: "utf8" })
    .map((name) => join(at, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

test("what a command shows never takes a call past what Cloud accepts", () => {
  const bytes = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value)).length;
  for (const text of ["é", "漢", '"', "a ", "\\n", "\u0001"])
    for (let size = 1000; size < 17_000; size += 331) {
      const body = text.repeat(Math.ceil(size / text.length));
      const line = `echo ${body} $X; git push`;
      const { params } = describeToolCall("Bash", { command: line })!;
      const { visible_commands, ...whole } = params;
      expect(visible_commands).toBeDefined();
      if (bytes(whole) <= 32 * 1024)
        expect(bytes(params)).toBeLessThanOrEqual(32 * 1024);
    }
});

describe("splitting a line shows nothing new", () => {
  const odd = [
    SECRET,
    `${SECRET}"b c`,
    `a "${SECRET}`,
    `x ${SECRET} y`,
    `${SECRET}; git push`,
    `${SECRET}&&x`,
    `é${SECRET}`,
  ];
  const single = (text: string) => `'${text}'`;
  const places: ((value: string) => string)[] = [
    (value) => `deploy --token ${single(value)}`,
    (value) => `deploy --token=${single(value)} --force`,
    (value) => `deploy "--token="${single(value)}`,
    (value) => `API_KEY=${single(value)} deploy`,
    (value) => `curl -H ${single(`Authorization: Bearer ${value}`)} u`,
    (value) => `ls && deploy --password ${single(value)} | cat`,
    (value) => `mysql -u root -p${single(value)} db`,
  ];
  test.each(odd.flatMap((value) => places.map((place) => place(value))))(
    "%s",
    (line) => {
      const { params, resource } = describeToolCall("Bash", { command: line })!;
      const { visible_commands, ...whole } = params;
      const before = JSON.stringify([whole, resource]).replace(/\\?["']/g, "");
      for (const { command } of (visible_commands ?? []) as {
        command: string;
      }[])
        for (const word of command.replace(/\\?["']/g, "").split(/\s+/))
          expect(before, word).toContain(word);
      if (!before.includes(SECRET))
        expect(JSON.stringify(visible_commands ?? [])).not.toContain(SECRET);
    },
  );
});

test("the adapter marks an incomplete ordinary display as unread", () => {
  const descriptor = describeToolCall("Bash", {
    command: `printf '%s' ${"sample".repeat(4_000)}`,
  });
  expect(descriptor?.params.visible_commands).toContainEqual({
    command: "",
    unread: true,
  });
});
