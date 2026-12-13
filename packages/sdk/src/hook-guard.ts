// The policy hook must never fail open. Claude Code runs the tool when a hook
// crashes or outlasts its time limit (observed with 2.1.330; `onFailure:
// "block"` covers only the hooks a setup marks with it), and Copilot runs it
// on a time-out. So while the hook works, an error nothing caught and a
// deadline under the hosts' limits both end it with exit 2, which blocks a
// tool call on every host. A step event (a subagent starting or stopping)
// ends with 0 instead: exit 2 there would keep the subagent from stopping,
// and a step that isn't recorded already keeps its gates closed.

import { Worker } from "node:worker_threads";

/** Under the shortest limit `nodrail apply` gives a hook: Copilot's 20 s. */
export const HOOK_DEADLINE_MS = 15_000;

/**
 * The plugin's hook, which asks the control plane about each call: Nodrail
 * answers at once, and past this the call is denied, within its 30 s limit.
 */
export const CLOUD_DEADLINE_MS = 25_000;

/** What failing means for the event in hand: blocked (2) until it is known to be a step. */
const current = {
  failure: 2,
  until: Infinity,
  refused: false,
  told: flags(),
};
/** What the watchdog is told: whether the event is a step, and whether the hook is done. */
const [STEP, DONE] = [0, 1];
function flags() {
  return new Int32Array(new SharedArrayBuffer(8));
}

/** The event read is a step's, not a tool call's. */
export function hookIsStep() {
  current.failure = 0;
  Atomics.store(current.told, STEP, 1);
}

/** The exit code a failure of the hook ends with now. */
export const hookFailure = () => current.failure;

/** The time the hook has left before its deadline, in ms. */
export const hookTimeLeft = () => current.until - performance.now();

/** What the hook keeps of its deadline to write its answer. */
const ANSWER_MS = 3_000;

/**
 * At most `ms`, and no more than the whole call has left: a patch's files are
 * judged one after the other, and waits that block also hold the timer below.
 * Outside a hook, \`ms\`.
 */
export const hookWait = (ms: number) =>
  Math.min(ms, Math.max(0, Math.floor(hookTimeLeft() - ANSWER_MS)));

/** A part of the call is refused, so nothing more is worth waiting for. */
export function hookRefused() {
  current.refused = true;
}

/** `hookWait`, and nothing once a part of the call is refused. */
export const hookTurnWait = (ms: number) =>
  current.refused ? 0 : hookWait(ms);

/** After the deadline above, whose exit code says more, and under Copilot's limit. */
const WATCHDOG_MS = HOOK_DEADLINE_MS + 1_000;

/**
 * The thread ends the process from outside its main one: a synchronous call
 * that never returns (an open or a read of something that isn't a file, a
 * full disk's device) also holds the timer above. A thread can't choose the
 * process's exit code, so the deny is written first, and the kill leaves a
 * failed exit, which Codex's command answers with its own deny.
 */
const WATCHDOG = `
const { workerData: { shared, done, step, ms, answer } } = require("node:worker_threads");
if (Atomics.wait(shared, done, 0, ms) === "timed-out") {
  try {
    if (!Atomics.load(shared, step)) require("node:fs").writeSync(1, answer);
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
}`;

/** The host a hook's command line names; Claude Code's names none. */
export const hostOf = (argv: readonly string[]) =>
  argv.includes("--host")
    ? (argv[argv.indexOf("--host") + 1] ?? "")
    : "claude-code";

/** Why a hook that never finished blocks the call. */
const STUCK = "Nodrail: the hook got stuck, so this action is blocked.";

/** The deny each host reads; none for Codex, whose hook command answers it. */
export function stuckAnswer(host: string) {
  if (host === "codex") return "";
  const deny = { permissionDecision: "deny", permissionDecisionReason: STUCK };
  return JSON.stringify(
    host === "copilot"
      ? deny
      : { hookSpecificOutput: { hookEventName: "PreToolUse", ...deny } },
  );
}

/**
 * Ends the process with `answer` unless the function this gives back is
 * called in time.
 */
export function watchHook(answer: string, ms = WATCHDOG_MS) {
  const shared = flags();
  current.told = shared;
  const thread = new Worker(WATCHDOG, {
    eval: true,
    // The process's own flags could make the thread's code mean something else.
    execArgv: [],
    workerData: { shared, done: DONE, step: STEP, ms, answer },
  });
  thread.unref();
  // Without a thread, the timer still ends every wait but a stuck call.
  thread.on("error", () => {});
  return () => {
    Atomics.store(shared, DONE, 1);
    Atomics.notify(shared, DONE);
  };
}

type Report = (text: string) => void;
type Exit = (code: number) => void;

/**
 * Runs the hook with an exit for whatever it doesn't handle: an uncaught
 * error, a rejected promise, or the deadline passing while it waits.
 * Everything is removed again when the hook returns.
 */
export async function guardHook(
  work: () => Promise<number>,
  report: Report,
  {
    exit,
    deadline = HOOK_DEADLINE_MS,
    host = "claude-code",
  }: { exit?: Exit; deadline?: number; host?: string } = {},
): Promise<number> {
  current.failure = 2;
  current.until = performance.now() + deadline;
  current.refused = false;
  const finished = exit ? null : watchHook(stuckAnswer(host));
  const fail = (why: string) => {
    report(
      current.failure
        ? `Nodrail: the hook ${why}, so this action is blocked.\n`
        : `Nodrail: the hook ${why}; the step isn't recorded.\n`,
    );
    (exit ?? process.exit)(current.failure);
  };
  const crashed = () => fail("failed");
  const timer = setTimeout(
    () => fail(`took longer than ${deadline / 1000} s`),
    deadline,
  );
  timer.unref();
  process.on("uncaughtException", crashed);
  process.on("unhandledRejection", crashed);
  try {
    return await work();
  } finally {
    finished?.();
    clearTimeout(timer);
    current.until = Infinity;
    current.refused = false;
    process.off("uncaughtException", crashed);
    process.off("unhandledRejection", crashed);
  }
}
