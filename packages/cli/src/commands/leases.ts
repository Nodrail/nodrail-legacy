// The run limit leases of this Git clone: list them, and release one
// session's after a person confirms that the host session and its calls
// have ended. Below them, how long calls waited for a slot and how long the
// calls under each limit take (limit-waits.ts).
import {
  git,
  ledgerDirectory,
  listLeases,
  machineLeaseDirectory,
  nodrailDirectory,
  readRuns,
  releaseLeases,
} from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";
import {
  durationsIn,
  fullRunNotes,
  waitsOf,
  waitsText,
} from "../limit-waits.ts";
import { windowStart } from "./audit.ts";

const USAGE =
  "Usage: nodrail leases list [--machine] | nodrail leases release <session-ref|session-id> --confirm-ended [--machine]";

function validateLeases(command: Pick<Command, "args" | "values">) {
  const [action, session] = command.args;
  if (action === "list" && command.args.length === 1) return;
  if (
    action !== "release" ||
    command.args.length !== 2 ||
    !session?.trim() ||
    !command.values["confirm-ended"]
  )
    throw new UsageError(USAGE);
}

/**
 * The clone's lease folder, or with `--machine` this machine's for the
 * repository (limits `across: machine`): both are named from a Git clone.
 */
function leaseDirectory(command: Command) {
  if (!git(command.io.cwd, ["rev-parse", "--git-common-dir"]))
    throw new CliError(
      "Run limit leases are scoped to a Git clone; run this command in that clone.",
    );
  return command.values.machine
    ? machineLeaseDirectory(command.io.cwd, command.io.env)!
    : nodrailDirectory(command.io.cwd, command.io.env);
}

/**
 * What to do about a place no machine holds: a control plane's has no lease
 * here, and only its own session gives it back.
 */
const SHARED =
  "A connected project's limits across the project or environment are counted by its control plane, not here. A call's place there is given back when the call finishes or, on Claude Code, its session's turn ends, and runs out 10 minutes after the call started; to free one now, stop its run in the console: all the run's calls are then denied until a person resumes it, and the command already running goes on.";

const where = (command: Command) =>
  command.values.machine
    ? "on this machine for this repository"
    : "in this clone";

/**
 * The last 7 days' waits in this clone, whatever store counted them. One
 * that can't be read is noted: the leases are still listed, as people come
 * here to free one.
 */
function waitsHere({ io: { cwd, env } }: Command, now: Date) {
  const notes: string[] = [];
  let runs: ReturnType<typeof readRuns> = [];
  try {
    runs = readRuns(ledgerDirectory(cwd, env), (file, why) =>
      notes.push(`Skipped ${file}: ${why}`),
    );
  } catch (error) {
    notes.push(
      `The waits for a slot can't be read: ${(error as Error).message}`,
    );
  }
  return {
    ...waitsOf(runs, windowStart("7d", now), durationsIn(cwd, env, now)),
    notes: [...notes, ...fullRunNotes(runs)],
  };
}

function list(command: Command) {
  const now = new Date();
  const leases = listLeases(leaseDirectory(command), now);
  const { notes, ...waits } = waitsHere(command, now);
  const shown = waits.limits.length
    ? ["", "Waits for a slot in this clone, last 7d", ...waitsText(waits)]
    : [];
  command.print({ leases, waits: { since: "7d", ...waits }, notes }, () =>
    [leasesText(leases, command), ...shown, ...notes].join("\n"),
  );
}

const leasesText = (leases: ReturnType<typeof listLeases>, command: Command) =>
  leases.length
    ? [
        "SESSION       HOLDS     LIMIT                 STARTED                   LAST SEEN                 EXPIRES",
        ...leases.map((each) =>
          [
            each.session.padEnd(13),
            each.holds.padEnd(9),
            each.limit.padEnd(21),
            each.started_at.padEnd(25),
            each.last_seen_at.padEnd(25),
            each.expired ? "expired" : each.expires_at,
          ].join(" "),
        ),
        "",
        "Once a session has ended, `nodrail leases release <session> --confirm-ended` frees its leases.",
      ].join("\n")
    : `No run limit leases are held ${where(command)}.`;

async function leases(command: Command) {
  validateLeases(command);
  if (command.args[0] === "list") return list(command);
  const session = command.args[1]!.trim();
  const released = releaseLeases(leaseDirectory(command), { session });
  command.print({ released }, () =>
    released
      ? `Released ${released} lease(s) of the confirmed-ended session.`
      : `No leases were held by that session.${command.values.machine ? "" : `\n${SHARED}`}`,
  );
}

export const leasesEntry = {
  run: leases,
  options: ["confirm-ended", "machine"],
  validate: validateLeases,
};
