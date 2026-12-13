// `nodrail evidence run|submit|show`: evidence a gate can
// wait for.
//
// - `run <name> -- <command>`: runtime-observed, on this machine. The CLI
//   reads the work's revision before and after the command and the JSON
//   the command wrote to $NODRAIL_EVIDENCE_OUT, validates it against the
//   evidence's pinned contract and records the event in the ledger folder.
//   The command's exit code alone is never a value. The setup guard
//   keeps agents from running this themselves.
// - `submit <name> --result <file>`: externally verified, from CI. It asks
//   GitHub Actions for an OIDC token for this workspace and sends the value
//   to Cloud, which checks who sent it. Retries are idempotent.
// - `show <name>`: what was recorded here, and whether each gate
//   requirement reading it is met for the current revision.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  declaredGateId,
  declaredGates,
  evidenceOf,
  isAccountable,
  type EvidenceContract,
  type PolicyDocument,
} from "@nodrail/sdk";
import {
  checkValue,
  PAYLOAD_BYTES,
  projectShape,
} from "@nodrail/sdk/contracts";
import {
  describeEvidence,
  EVIDENCE_RUN_PRODUCER as PRODUCER,
  evidenceShortfall,
  pinnedProducer,
  ledgerDirectory,
  readEvidence,
  recordEvidence,
  type EvidenceEvent,
} from "@nodrail/sdk/ledger";
import { cleanRevision, readWorkRevision } from "@nodrail/sdk/revision";
import { visibleLines } from "../api.ts";
import { CliError, UsageError, type Io } from "../io.ts";
import { readBounded } from "../read-bounded.ts";
import { commandToRun, spawn } from "../spawn.js";
import { contractOf, parseEvidenceArgs, short } from "./evidence-shared.ts";
import { parseSubmitArgs, submitEvidence } from "./evidence-submit.ts";
import { policyHere } from "./policy-here.ts";
import {
  checkSubcommand,
  parsedSubcommand,
  runSubcommand,
} from "./subcommands.ts";
import { keySubject, subjectKey } from "../contracts/key-subject.ts";

export { SUBMIT_EXIT } from "./evidence-submit.ts";

export const EVIDENCE_USAGE = `Usage:
  nodrail evidence run <name> [--policy <file>] -- <command> [args…]
  nodrail evidence submit <name> --result <file> --workspace <id> -e <environment> [--for <value>] [--key <k>] [--policy <file>] [--url <url>]
  nodrail evidence show <name> [--policy <file>] [--json]`;

type Reading = {
  state: EvidenceEvent["validation"]["state"];
  issues: EvidenceEvent["validation"]["issues"];
  value: Record<string, unknown> | null;
};

/** What the command wrote, checked against the whole contract. */
function readResult(file: string, contract: EvidenceContract): Reading {
  const missing: Reading = { state: "missing", issues: [], value: null };
  const invalid = (code: string): Reading => ({
    state: "invalid",
    issues: [{ path: "(value)", code }],
    value: null,
  });
  let value: unknown;
  try {
    const bytes = readBounded(file, PAYLOAD_BYTES.evidence);
    if (bytes === null) return invalid("size");
    if (bytes.length === 0) return missing;
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
    return invalid("json");
  }
  const checked = checkValue(contract.shape, value, PAYLOAD_BYTES.evidence);
  if (checked.state === "valid")
    return { state: "valid", issues: [], value: checked.value };
  return {
    state: "invalid",
    issues: checked.issues.slice(0, 20).map(({ path, code }) => ({
      path: path.slice(0, 400),
      code: code.slice(0, 40),
    })),
    value: null,
  };
}

/**
 * Runs the command with the terminal; its exit code, 127 when it can't
 * start. On Windows a bare name runs only from an absolute PATH folder,
 * never the working folder, as a check's does.
 */
function runCommand(command: string[], cwd: string, env: Io["env"]) {
  const program = commandToRun(command[0]!, env);
  if (program === null)
    return Promise.resolve({
      code: 127,
      error: `${command[0]} isn't in a folder on PATH.`,
    });
  return new Promise<{ code: number; error: string | null }>((done) => {
    const child = spawn(program, command.slice(1), {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: "inherit",
    });
    child.on("error", (error) => done({ code: 127, error: error.message }));
    child.on("close", (code, signal) =>
      done({ code: code ?? (signal ? 128 : 1), error: null }),
    );
  });
}

function parseRunArgs(rest: string[]) {
  const split = rest.indexOf("--");
  if (split < 0 || split === rest.length - 1)
    throw new UsageError(
      "`nodrail evidence run` needs the command after --: nodrail evidence run <name> -- <command>",
    );
  const { values, positionals } = parseEvidenceArgs(rest.slice(0, split));
  const command = rest.slice(split + 1);
  const [name, extra] = positionals;
  if (!name || extra !== undefined)
    throw new UsageError(
      "Usage: nodrail evidence run <name> [--policy <file>] -- <command>",
    );
  return { name, values, command };
}

/** What the recorded result is about, in words. */
function subjectWords(
  subject: EvidenceEvent["subject"],
  before: string | null,
  problem: string | null | undefined,
) {
  if (subject?.kind === "key") return `, for ${subject.key} ${subject.value}`;
  if (subject) return `, subject ${short(subject.digest)}`;
  return before === null
    ? `; the revision can't be read (${problem ?? "git didn't answer"}), so the subject is unknown`
    : "; the work changed while it ran, so the subject is unknown";
}

async function run(
  { name, values, command }: ReturnType<typeof parseRunArgs>,
  io: Io,
) {
  const document = policyHere({ cwd: io.cwd, home: io.home, ...values });
  const contract = contractOf(document, name, "runtime-observed");
  const pinned = pinnedProducer(contract);
  if (pinned !== null && pinned !== PRODUCER)
    throw new CliError(
      `${name} counts only when ${pinned} records it (the policy's sources pin it), so \`nodrail evidence run\` can't produce it.`,
    );
  const key = subjectKey(contract.subject);
  // A result about a key is about this run's value, read before it runs.
  const about = key ? keySubject(io, document, { evidence: name, key }) : null;
  const ledger = ledgerDirectory(io.cwd, io.env);
  const folder = mkdtempSync(join(tmpdir(), "nodrail-evidence-"));
  const out = join(folder, "result.json");
  try {
    const first = readWorkRevision(io.cwd);
    const before = first.digest;
    const started = new Date().toISOString();
    const ran = await runCommand(command, io.cwd, {
      ...io.env,
      NODRAIL_EVIDENCE_OUT: out,
    });
    const finished = new Date().toISOString();
    const after = readWorkRevision(io.cwd).digest;
    if (ran.error)
      io.err(`nodrail: ${command[0]} couldn't start: ${ran.error}`);
    // A revision that changed while it ran: the result is about neither.
    const subject: EvidenceEvent["subject"] =
      about ??
      (before !== null && before === after
        ? { kind: "revision" as const, digest: before }
        : null);
    const reading = readResult(out, contract);
    const event: EvidenceEvent = {
      type: "evidence.recorded",
      event: randomUUID(),
      evidence: name,
      contract: contract.contract,
      projection: projectShape(contract.shape).digest,
      producer: { class: "runtime-observed", id: PRODUCER },
      subject,
      observed: {
        exit_code: ran.code,
        started_at: started,
        finished_at: finished,
      },
      validation: { state: reading.state, issues: reading.issues },
      value: reading.value,
    };
    recordEvidence(ledger, event);
    const why = subjectWords(subject, before, first.problem);
    const said =
      reading.state === "missing"
        ? "missing: the command wrote nothing to $NODRAIL_EVIDENCE_OUT"
        : reading.state === "invalid"
          ? `invalid (${reading.issues.map((i) => `${i.path}: ${i.code}`).join(", ")})`
          : "valid";
    io.err(
      `nodrail: recorded ${name}: ${said}${why} (exit ${ran.code}, event ${event.event}).`,
    );
    if (ran.code !== 0) return ran.code;
    return reading.state === "valid" ? 0 : 1;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The local events of one evidence, newest first, with what each gate makes of them. */
function parseShowArgs(rest: string[]) {
  const { values, positionals } = parseEvidenceArgs(rest);
  const [name, extra] = positionals;
  if (!name || extra !== undefined)
    throw new UsageError("Usage: nodrail evidence show <name>");
  return { name, values };
}

function show({ name, values }: ReturnType<typeof parseShowArgs>, io: Io) {
  const ledger = ledgerDirectory(io.cwd, io.env);
  const events = readEvidence(ledger, name);
  const read = readWorkRevision(io.cwd);
  const subject = read.digest;
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: io.cwd,
    encoding: "utf8",
  });
  const clean = head.status === 0 ? cleanRevision(head.stdout.trim()) : null;
  let document: PolicyDocument | null = null;
  try {
    document = policyHere({ cwd: io.cwd, home: io.home, ...values });
  } catch {
    document = null;
  }
  const reader = { local: () => events, remote: () => null };
  const gates =
    document && isAccountable(document)
      ? declaredGates(document.gates).flatMap((gate) =>
          evidenceOf(gate).flatMap((need, index) =>
            need.evidence === name
              ? [
                  {
                    gate: declaredGateId(gate),
                    index,
                    need: describeEvidence(need),
                    unmet:
                      need.authority === "externally-verified"
                        ? "Cloud's to confirm: the hook asks it"
                        : evidenceShortfall(
                            need,
                            { gate: gate.id, index },
                            {
                              subject,
                              clean,
                              problem: read.problem,
                              evidence: reader,
                              contract: document.evidence[need.evidence],
                            },
                          ),
                  },
                ]
              : [],
          ),
        )
      : [];
  if (values.json) {
    io.out(JSON.stringify({ evidence: name, subject, events, gates }, null, 2));
    return 0;
  }
  const lines = [
    `${name}: ${events.length} event${events.length === 1 ? "" : "s"} recorded here; ${subject ? `the work is at ${short(subject)}` : `the work's revision can't be read: ${read.problem ?? "git didn't answer"}`}.`,
    ...events
      .slice(-10)
      .reverse()
      .map(
        (e) =>
          `  ${e.observed.finished_at}  ${e.validation.state.padEnd(7)}  ${e.subject?.kind === "key" ? `for ${e.subject.key} ${e.subject.value}` : `subject ${short(e.subject?.digest)}${e.subject?.digest === subject && subject ? " (this revision)" : ""}`}  exit ${e.observed.exit_code}  contract ${short(e.contract)}`,
      ),
    ...gates.map(
      (g) =>
        `Gate ${g.gate} #${g.index + 1}, ${g.need}: ${g.unmet === null ? "met here" : `not met: ${g.unmet}`}.`,
    ),
  ];
  io.out(visibleLines(lines.join("\n")));
  return 0;
}

const subcommands = {
  run: parsedSubcommand(parseRunArgs, run),
  show: parsedSubcommand(parseShowArgs, show),
  submit: parsedSubcommand(parseSubmitArgs, submitEvidence),
};

export const checkEvidenceArgs = (args: string[]) =>
  checkSubcommand(subcommands, EVIDENCE_USAGE, args);

/** `nodrail evidence <run|submit|show> …`; answers its exit code. */
export const evidence = (args: string[], io: Io) =>
  runSubcommand(subcommands, EVIDENCE_USAGE, args, io);
