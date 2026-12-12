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
import {
  checkSubjectProblems,
  keyCheckFiles,
  keyCheckNotes,
  keyNeedNotes,
  unprotectedArgs,
} from "../src/contracts/check-subjects.ts";
import { serverFor } from "../src/mcp/main.ts";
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
  env?: Record<string, string>,
) {
  const project = projectFolder(
    { "nodrail.yaml": manifest, "policy.yaml": POLICY },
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
  const { project } = await lockedOn("ENG-7", MANIFEST(), env);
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
    "signoff can't be recorded: this run's issue is ENG-7, and the branch gives ENG-8",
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
