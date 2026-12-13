import { decisionSink, type DecisionSink } from "./decision-report.ts";
import type { HookRun, HookIo } from "./hook-command.ts";
import type { HookConnection } from "./hook-connection.ts";
import { telemetryObserver, type Observed } from "./hook-telemetry.ts";
import type { LocalHookOptions } from "./local-hook.ts";
import { policyDigestWarning } from "./hook-policy-digest.ts";

/** The host as the hook reports it: Copilot's calls are judged as Claude Code's. */
export const hostName = (host: string | undefined) =>
  host === "codex" || host === "copilot" ? host : "claude-code";

/** What telemetry and the `--report` sink both start from, for a file. */
const reportingFrom = (
  run: HookRun,
  io: HookIo,
  file: string,
  settings?: HookConnection | null,
) => ({
  file,
  host: hostName(run.values.host),
  document: run.document,
  paths: run.paths,
  policyDigest: run.policyDigest,
  home: io.home,
  self: io.self ?? [process.argv[1] ?? ""],
  warn: (text: string) => io.writeError(text),
  connectedSink: settings?.decide === "cloud",
});

/**
 * The `--report` sink, which records decisions in Nodrail, or null. A
 * verified cloud connection also supplies the sink.
 */
export function sinkOf(
  run: HookRun,
  io: HookIo,
  settings: HookConnection | null,
  token?: string,
) {
  const report =
    settings?.decide === "cloud" ? run.values.connect : run.values.report;
  const sink =
    report && (settings?.decide !== "cloud" || token)
      ? decisionSink({
          ...reportingFrom(run, io, report, settings),
          env: io.env,
          includeArguments:
            settings?.decide === "cloud" && settings.report_arguments,
          verified:
            settings?.decide === "cloud"
              ? { config: settings, token }
              : undefined,
        })
      : null;
  return sink;
}

export function reportingSink(
  run: HookRun,
  io: HookIo,
  settings: HookConnection | null,
  token?: string,
) {
  const sink = sinkOf(run, io, settings, token);
  if (run.values.report && run.policyDigest && run.paths[0]) {
    const warning = policyDigestWarning(run.paths[0], run.policyDigest);
    if (warning) io.writeError(warning);
  }
  sink?.inventory?.();
  return sink;
}

/** The host event's session id, when it names one. */
export function sessionOf(stdin: string): string | null {
  try {
    const id = (JSON.parse(stdin) as { session_id?: unknown } | null)
      ?.session_id;
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

export const reporterOptions = (
  settings: HookConnection | null,
  stdin: string,
) => ({ settings, session: sessionOf(stdin) });

/**
 * Telemetry's observer and run reporter, and the sink's observer, or none.
 * Run events carry the event's session (hashed), so the session's measured
 * usage joins the run.
 */
export function reporterOf(
  run: HookRun,
  io: HookIo,
  sink: DecisionSink | null,
  options: { settings: HookConnection | null; session?: string | null },
) {
  const { settings, session = null } = options;
  const { telemetry } = run.values;
  const reporter = telemetry
    ? telemetryObserver({
        ...reportingFrom(run, io, telemetry, settings),
        connectedSink: settings?.decide === "cloud" && sink !== null,
      })
    : null;
  const observers = [reporter?.observe, sink?.observe].filter(
    (observe): observe is NonNullable<typeof observe> => Boolean(observe),
  );
  const report: LocalHookOptions["report"] =
    reporter || sink
      ? (run, event, step, keys) => {
          // Only keys declared `share: cloud` are handed here, to either.
          // A call that went ahead unanswered is told to the control plane
          // that didn't answer it, and to no other receiver.
          if (event.type !== "run.unreachable")
            // A finished step is reported under the keys it counts for.
            reporter?.report(run, event, session, step?.counts ?? keys);
          sink?.step(run, event, step, keys);
        }
      : null;
  return {
    observe: observers.length
      ? (observed: Observed) => {
          for (const observe of observers) observe(observed);
        }
      : null,
    report,
  };
}

export function reportingHooks(
  run: HookRun,
  io: HookIo,
  sink: DecisionSink | null,
  source: { settings: HookConnection | null; event: { stdin: string } },
) {
  return reporterOf(
    run,
    io,
    sink,
    reporterOptions(source.settings, source.event.stdin),
  );
}
