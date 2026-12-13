// Engine level 10: a check about the run's key (`subject: none`) and
// `nodrail evidence run` for evidence about a key record the run's value,
// read where the key is declared, never an argument from the agent; plan
// refuses a check whose subject doesn't match its evidence's.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";
import { ledgerDirectory, readEvidence, record } from "@nodrail/sdk/ledger";
import { parse } from "yaml";
import {
  checkSubjectProblems,
  keyCheckFiles,
  keyCheckNotes,
  keyNeedNotes,
  unprotectedArgs,
} from "../src/contracts/check-subjects.ts";
import { serverFor } from "../src/mcp/main.ts";
import { lockText, readLock, type Lock } from "../src/project/lockfile.ts";
import { checkGateNotes } from "../src/setup/check-gates.ts";
import { projectFolder } from "./support/project-folder.ts";

const node = JSON.stringify(process.execPath);

const savedEnv = { ...process.env };
let testHome = "";
beforeAll(() => {
  testHome = mkdtempSync(join(tmpdir(), "nodrail-keyed-home-"));
  process.env.HOME = testHome;
  process.env.XDG_CONFIG_HOME = join(testHome, "xdg");
});
afterAll(() => {
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(testHome, { recursive: true, force: true });
});

const MANIFEST = (checkSubject = "none") => `kind: nodrail.project/v1
imports: ["./policy.yaml"]
keys:
  issue:
    from: ["branch:([A-Z][A-Z0-9]+-\\\\d+)"]
shapes:
  approval:
    properties:
      exit_code: { type: integer }
evidence:
  approval:
    shape: approval
    producers: [{ class: runtime-observed }]
    subject: key.issue
  signoff:
    shape: approval
    producers: [{ class: runtime-observed }]
    subject: key.issue
checks:
  approval:
    command: [${node}, "-e", "console.log('asked about ' + process.env.NODRAIL_KEY_ISSUE)"]
    subject: ${checkSubject}
`;

const POLICY = `- required_engine_version: 10
- sources:
    evidence: { signoff: cli:evidence-run }
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Approved before a push
  command: { prefix: git push }
  requires:
    - { evidence: approval, authority: runtime-observed, subject: key.issue, max_age: 1h, where: { exit_code: 0 } }
    - { evidence: signoff, authority: runtime-observed, subject: key.issue }
`;

async function lockedOn(
  branch: string,
  manifest = MANIFEST(),
  policy = POLICY,
  env?: Record<string, string>,
) {
  const project = projectFolder(
    { "nodrail.yaml": manifest, "policy.yaml": policy },
    env,
  );
  onTestFinished(() => {
    rmSync(project.cwd, { recursive: true, force: true });
    rmSync(project.home, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project.cwd });
  git("init", "--quiet");
  git("checkout", "-q", "-b", branch);
  const lock = await project.run("policy", "lock");
  if (lock.code !== 0) return { project, lock };
  git("add", "--all");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=user@example.com",
    "commit",
    "-qm",
    "checks",
  );
  return { project, lock };
}

test("a subject: none check records its result for the run's issue, read from the branch", async () => {
  const { project, lock } = await lockedOn("ENG-7");
  expect(lock.code, lock.out + lock.err).toBe(0);
  // Evidence read by key asks for an engine that reads it.
  expect(project.read("nodrail.lock.yaml")).toMatch(/^engine: 10$/m);
  const server = await serverFor(
    ["--allow-checks"],
    {},
    { cwd: project.cwd, home: project.home },
  );
  const client = new Client({ name: "test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  onTestFinished(() => client.close());
  const result = await client.callTool({
    name: "nodrail_run_check",
    arguments: { name: "approval" },
  });
  const [first] = result.content as { text: string }[];
  const answer = JSON.parse(first!.text) as Record<string, unknown>;
  expect(answer.recorded).toBe(true);
  // The command saw the run's value; the agent passed only the name.
  expect(answer.output).toMatchObject({
    stdout: expect.stringContaining("asked about ENG-7"),
  });
  const [event] = readEvidence(
    ledgerDirectory(project.cwd, process.env),
    "approval",
  );
  expect(event?.subject).toEqual({ kind: "key", key: "issue", value: "ENG-7" });

  const signed = await project.run(
    "evidence",
    "run",
    "signoff",
    "--",
    process.execPath,
    "-e",
    "",
  );
  expect(signed.err).toContain("for issue ENG-7");
  const [signoff] = readEvidence(
    ledgerDirectory(project.cwd, process.env),
    "signoff",
  );
  expect(signoff?.subject).toEqual({
    kind: "key",
    key: "issue",
    value: "ENG-7",
  });
  // Plan tells the reviewer the check runs what agents can edit.
  expect(keyCheckNotes(MANIFEST())).toEqual([
    expect.stringContaining(
      "check approval (subject: none) is about the run's key, not the code",
    ),
  ]);
});

test("nothing is recorded while the run's issue and the branch disagree", async () => {
  const env = { NODRAIL_RUN: "one-run" };
  const { project } = await lockedOn("ENG-7", MANIFEST(), POLICY, env);
  const ledger = ledgerDirectory(project.cwd, process.env);
  record(ledger, "one-run", {
    type: "run.key",
    at: new Date().toISOString(),
    name: "issue",
    value: "ENG-7",
    source: "branch:([A-Z][A-Z0-9]+-\\d+)",
  });
  const signoff = () =>
    project.run("evidence", "run", "signoff", "--", process.execPath, "-e", "");
  execFileSync("git", ["switch", "-qc", "ENG-8"], { cwd: project.cwd });
  const refused = await signoff();
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain(
    "signoff can't be recorded: this run's issue is ENG-7 (from the branch), and the branch gives ENG-8",
  );
  expect(readEvidence(ledger, "signoff")).toEqual([]);
  execFileSync("git", ["switch", "-q", "ENG-7"], { cwd: project.cwd });
  expect((await signoff()).err).toContain("for issue ENG-7");
  expect(readEvidence(ledger, "signoff")).toHaveLength(1);
});

test("plan refuses a check whose subject doesn't match its evidence's", async () => {
  const { lock } = await lockedOn("ENG-8", MANIFEST("work"));
  expect(lock.code).not.toBe(0);
  expect(lock.err).toContain(
    "check approval runs on the work, but its evidence approval is about key.issue; give the check subject: none",
  );
  expect(
    checkSubjectProblems(`checks:
  tests: { command: [pnpm, test], subject: none }
evidence:
  tests: { subject: revision }
`),
  ).toEqual([
    "check tests has subject: none, so its evidence tests must be about a key (subject: key.<name>), not revision",
  ]);
});

test("the files a subject: none check runs are kept from agents; a link is refused", async () => {
  const script = MANIFEST().replace(
    `command: [${node}, "-e", "console.log('asked about ' + process.env.NODRAIL_KEY_ISSUE)"]`,
    "command: [sh, scripts/approval.sh]",
  );
  const project = projectFolder({
    "nodrail.yaml": script,
    "policy.yaml": POLICY,
    "scripts/approval.sh": "exit 0\n",
  });
  onTestFinished(() => {
    rmSync(project.cwd, { recursive: true, force: true });
    rmSync(project.home, { recursive: true, force: true });
  });
  expect(keyCheckFiles(project.cwd)).toEqual(["scripts/approval.sh"]);
  expect(unprotectedArgs(project.cwd, script)).toEqual([]);
  // Windows makes a link only with a privilege the runner may lack.
  if (process.platform === "win32") return;
  rmSync(join(project.cwd, "scripts/approval.sh"));
  symlinkSync(
    join(project.cwd, "policy.yaml"),
    join(project.cwd, "scripts/approval.sh"),
  );
  const lock = await project.run("policy", "lock");
  expect(lock.code).not.toBe(0);
  expect(lock.err).toContain(
    "check approval (subject: none) runs scripts/approval.sh, which isn't a regular file",
  );
});

test("plan notes a requirement about a key with no max_age", () => {
  const effective = POLICY.replace(", max_age: 1h", "");
  const notes = keyNeedNotes(
    `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: ["branch:([A-Z][A-Z0-9]+-\\\\d+)"] }
    shapes:
      approval: { properties: { exit_code: { type: integer } } }
    evidence:
      approval: { shape: approval, producers: [{ class: runtime-observed }], subject: key.issue }
      signoff: { shape: approval, producers: [{ class: runtime-observed }], subject: key.issue }
- sources:
    evidence: { approval: runtime:check }
${effective.replace("- required_engine_version: 10\n", "")}`,
  );
  expect(notes).toEqual([
    expect.stringContaining(
      "accepts approval for this run's issue from any time",
    ),
    expect.stringContaining(
      "accepts signoff for this run's issue from any time",
    ),
  ]);
});

test("policy lock lists a subject: none check as a permission change, until it is committed", async () => {
  const { project, lock } = await lockedOn("ENG-9");
  expect(lock.code, lock.out + lock.err).toBe(0);
  expect(lock.out).toMatch(
    /Permissions, compared with .*:\n  5 permission changes\./,
  );
  expect(lock.out).toMatch(/^ +Checks$/m);
  expect(lock.out).toMatch(
    /granted\s+check approval "approval": added with subject: none: it runs as you, with what your account can reach/,
  );
  expect(lock.out).toContain("command: ");
  // Committed as it is, it is no longer a change; its command changed is.
  project.write(
    "nodrail.yaml",
    MANIFEST().replace("asked about", "asked now about"),
  );
  const again = await project.run("policy", "lock");
  expect(again.code, again.err).toBe(0);
  expect(again.out).toMatch(
    /needs review\s+check approval "approval": changed, with subject: none/,
  );
  expect(again.out).toContain("asked now about");
  // Locked but not committed, it is still shown to whoever locks next.
  const unchanged = await project.run("policy", "lock");
  expect(unchanged.out).toContain("nodrail.lock.yaml is up to date.");
  expect(unchanged.out).toContain('check approval "approval": changed');
});

const committed = (cwd: string) => {
  execFileSync("git", ["add", "--all"], { cwd });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=user@example.com",
      "commit",
      "-qm",
      "change",
    ],
    { cwd },
  );
};

test("a check changed and committed before policy lock is still shown", async () => {
  const { project } = await lockedOn("ENG-9");
  project.write(
    "nodrail.yaml",
    MANIFEST().replace("asked about", "asked now about"),
  );
  committed(project.cwd);
  const changed = await project.run("policy", "lock");
  expect(changed.code, changed.err).toBe(0);
  expect(changed.out).toMatch(
    /needs review\s+check approval "approval": changed, with subject: none/,
  );
  committed(project.cwd);
  const same = await project.run("policy", "lock");
  expect(same.out).not.toContain("check approval");
});

test("outside git, a check is compared with the lock on disk: changed is changed, removed is revoked", async () => {
  const WITHOUT = MANIFEST().slice(0, MANIFEST().indexOf("keys:"));
  const WITH = (asks: string) =>
    MANIFEST()
      .replace("asked about", asks)
      .replace(/  signoff:[\s\S]*?(?=checks:)/, "");
  const project = projectFolder({
    "nodrail.yaml": WITHOUT,
    "policy.yaml":
      "- rule: Push\n  command: { prefix: git push }\n  effect: allow\n",
  });
  onTestFinished(() => {
    rmSync(project.cwd, { recursive: true, force: true });
    rmSync(project.home, { recursive: true, force: true });
  });
  const locking = async (manifest: string) => {
    project.write("nodrail.yaml", manifest);
    const { code, out, err } = await project.run("policy", "lock");
    expect(code, err).toBe(0);
    return out;
  };
  expect(await locking(WITHOUT)).not.toContain("check approval");
  expect(await locking(WITH("one"))).toMatch(/granted\s+check approval/);
  expect(await locking(WITH("two"))).toMatch(
    /needs review\s+check approval "approval": changed, with subject: none/,
  );
  expect(await locking(WITHOUT)).toMatch(/revoked\s+check approval/);
  expect(await locking(WITHOUT)).not.toContain("check approval");
});

test("a lock that records no checks says there is nothing to compare them with", async () => {
  const { project } = await lockedOn("ENG-9");
  // As a nodrail before this one writes it: the same lock, without the line.
  project.write(
    "nodrail.lock.yaml",
    project.read("nodrail.lock.yaml").replace(/^# checks: .*\n/m, ""),
  );
  committed(project.cwd);
  const { code, out } = await project.run("policy", "lock");
  expect(code).toBe(0);
  expect(out).toContain(
    "Checks: nothing to compare with: the last committed nodrail.lock.yaml has no `# checks:` line (an older nodrail writes none). Each is shown as added.",
  );
  expect(out).toMatch(/granted\s+check approval/);
});

test("it says so too when the check went from nodrail.yaml with the line", async () => {
  const { project } = await lockedOn("ENG-9");
  project.write(
    "nodrail.lock.yaml",
    project.read("nodrail.lock.yaml").replace(/^# checks: .*\n/m, ""),
  );
  project.write(
    "nodrail.yaml",
    MANIFEST().slice(0, MANIFEST().indexOf("keys:")),
  );
  project.write(
    "policy.yaml",
    "- rule: Push\n  command: { prefix: git push }\n  effect: allow\n",
  );
  committed(project.cwd);
  const { code, out, err } = await project.run("policy", "lock");
  expect(code, err).toBe(0);
  expect(out).toContain(
    "Checks: nothing to compare with: the last committed nodrail.lock.yaml has no `# checks:` line (an older nodrail writes none).",
  );
  expect(out).not.toContain("shown as added");
});

test.each<[string, (line: string) => string]>([
  [
    "two lines, the first one matching",
    (line) => `${line.replace("asked about", "asked now about")}\n${line}`,
  ],
  ["a line that isn't JSON", (line) => `${line}}`],
  ["a line that isn't checks", () => '# checks: {"approval":{"run":"x"}}'],
])("%s in the lock can't be read, and is said", async (_n, edited) => {
  const { project } = await lockedOn("ENG-9");
  project.write(
    "nodrail.yaml",
    MANIFEST().replace("asked about", "asked now about"),
  );
  project.write(
    "nodrail.lock.yaml",
    project
      .read("nodrail.lock.yaml")
      .replace(/^# checks: .*/m, (line) => edited(line)),
  );
  committed(project.cwd);
  const { code, out, err } = await project.run("policy", "lock");
  expect(code, err).toBe(0);
  expect(out).toContain(
    "Checks: nothing to compare with: the last committed nodrail.lock.yaml has a `# checks:` line that can't be read, or more than one. Each is shown as added.",
  );
  expect(out).toMatch(/granted\s+check approval/);
  expect(project.read("nodrail.lock.yaml").match(/^# checks:/gm)).toHaveLength(
    1,
  );
});

test("a stale lock whose line was made to match the changed check is said", async () => {
  const { project } = await lockedOn("ENG-9");
  const change = (file: string) =>
    project.write(
      file,
      project.read(file).replace("asked about", "asked now about"),
    );
  change("nodrail.yaml");
  change("nodrail.lock.yaml");
  committed(project.cwd);
  const said =
    "Checks: approval matches the last committed nodrail.lock.yaml, so no change is shown, but that lock wasn't made from the nodrail.yaml beside it. Read the check in nodrail.yaml yourself.";
  expect((await project.run("policy", "lock")).out).toContain(said);
  // Locked and committed, the two agree again.
  committed(project.cwd);
  project.write("nodrail.yaml", `${project.read("nodrail.yaml")}# a note\n`);
  expect((await project.run("policy", "lock")).out).not.toContain(said);
});

test("with no subject: none check, the lock's line is empty, and is compared with", async () => {
  const { project, lock } = await lockedOn(
    "ENG-9",
    MANIFEST().slice(0, MANIFEST().indexOf("keys:")),
    "- rule: Push\n  command: { prefix: git push }\n  effect: allow\n",
  );
  expect(lock.code, lock.err).toBe(0);
  expect(project.read("nodrail.lock.yaml")).toMatch(/^# checks: \{\}$/m);
  project.write("nodrail.yaml", `${project.read("nodrail.yaml")}# a note\n`);
  const noted = await project.run("policy", "lock");
  expect(noted.out).toContain("Updated nodrail.lock.yaml");
  expect(noted.out).not.toContain("Checks:");
  // One added after it is a change from none, not one nothing is known of.
  project.write("nodrail.yaml", MANIFEST());
  project.write("policy.yaml", POLICY);
  const added = await project.run("policy", "lock");
  expect(added.code, added.err).toBe(0);
  expect(added.out).toMatch(/granted\s+check approval/);
  expect(added.out).not.toContain("nothing to compare with");
});

test("the lock records the checks in a line other versions skip, and only then", async () => {
  const { project } = await lockedOn("ENG-9");
  const text = project.read("nodrail.lock.yaml");
  expect(text.match(/^# checks: /gm)).toHaveLength(1);
  const lock = readLock(text) as Lock;
  expect(Object.keys(lock.checks ?? {})).toEqual(["approval"]);
  // Nothing of it is YAML an older, strict reader would refuse.
  expect(parse(text)).not.toHaveProperty("checks");
  // A command can't end the line and add to the lock.
  const odd = {
    ...lock,
    checks: {
      x: {
        command: ["a\nlock: 9\u2028\u0085b"],
        subject: "none" as const,
        timeout_seconds: 120,
      },
    },
  };
  expect(lockText(odd).split(/[\n\u2028\u0085]/)).toHaveLength(
    lockText(lock).split("\n").length,
  );
  expect((readLock(lockText(odd)) as Lock).checks).toEqual(odd.checks);
});

test("plan prints the command that gives the host the check tool", async () => {
  const { project } = await lockedOn("ENG-10");
  const notes = (runtime: "claude-code" | "codex" | "copilot") =>
    checkGateNotes(
      { root: project.cwd },
      (readLock(project.read("nodrail.lock.yaml")) as Lock).baseline,
      runtime,
    ).filter((note) => note.includes("--allow-checks"));
  expect(notes("claude-code")).toEqual([
    "Check approval opens a gate. An agent runs it with the MCP tool nodrail_run_check, which apply doesn't set up: run `claude mcp add checks -- npx -y @nodrail/cli mcp --allow-checks` in this folder, unless you have already.",
  ]);
  expect(notes("codex")[0]).toContain(
    "`codex mcp add checks -- npx -y @nodrail/cli mcp --allow-checks`",
  );
  expect(notes("copilot")[0]).toContain(
    "`copilot mcp add checks -- npx -y @nodrail/cli mcp --allow-checks`",
  );
});
