import type { Metadata } from "next";
import { Card } from "@/components/app/card";
import { ActivityLink } from "@/features/activity/components/activity-link";
import { PageTour } from "@/features/guidance/components/page-tour";
import { RunAtAGlance } from "@/features/overview/run/run-at-a-glance";
import {
  RunGuardsPanel,
  RunOverlapsPanel,
} from "@/features/overview/run/run-panels";
import { TelemetryBudgets } from "@/features/policies/components/telemetry-budgets";
import { RunJobPanel } from "@/features/runs/components/run-job-panel";
import { RunTimeline } from "@/features/runs/components/run-timeline";
import { RunRefusedNote } from "@/features/runs/components/run-refused-note";
import { RunUnansweredPanel } from "@/features/runs/components/run-unanswered-panel";
import { RunUsagePanel } from "@/features/usage/components/run-usage-panel";
import { RunStopControl } from "@/features/stops/components/run-stop-control";
import { RunActivityPanel } from "@/features/live/components/run-activity-panel";
import { RunOutcomePanel } from "@/features/outcomes/components/run-outcome-panel";
import { PageHeader } from "@/features/shell/components/page-header";
import { readForPage } from "@/features/shell/load-view";
import { formatUtc } from "@/lib/time";
import { getRun } from "@/server/modules/runs";
import { runOverviewOf } from "@/server/modules/dashboard";
import { DataEmpty } from "@/components/app/data-table";
import { appPath } from "@/lib/product-path";

export const metadata: Metadata = { title: "Run" };

/**
 * One run, whole: how it stands and what it cost at a glance, its stop, the
 * declared job it runs and its attempts, its timeline of steps and decisions,
 * the calls that went ahead unanswered, then its measured usage, telemetry
 * budgets, loop guards, live sessions and overlaps, and the pull request it
 * merged as. The run is the check that can reject this address, so no
 * placeholder streams before it.
 */
export default async function RunPage({
  params,
}: PageProps<"/app/[workspace]/[environment]/activity/runs/[run]">) {
  const { workspace, environment, run: runId } = await params;
  const { run, canManage } = await readForPage(workspace, async (context) => ({
    run: await runOverviewOf(
      context,
      environment,
      await getRun(context, environment, runId),
    ),
    canManage: context.capabilities.has("agents:manage"),
  }));
  const base = appPath(workspace, environment);
  return (
    <>
      <PageHeader
        title={run.key}
        purpose={`Run started ${formatUtc(run.createdAt)} by ${run.installationName}`}
        back={{ href: `${base}/activity?view=runs`, label: "Back to runs" }}
        action={
          <ActivityLink
            href={`${base}/activity?run=${run.id}`}
            data-tour="run-activity"
          />
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 *:min-w-0">
        <div data-tour="run-summary">
          <RunAtAGlance run={run} />
        </div>
        <RunStopControl
          workspace={workspace}
          environment={environment}
          run={run}
          canManage={canManage}
        />
        <RunRefusedNote refused={run.refused} />
        <RunJobPanel job={run.job} base={base} />
        <div data-tour="run-timeline">
          <Card
            title="Timeline"
            description="Steps as each integration reported them, and every action decided in this run. A verdict is what the agent said."
          >
            {run.timeline.length ? (
              <RunTimeline
                entries={run.timeline}
                mainAgent={run.agentKey}
                activityPath={`${base}/activity`}
              />
            ) : (
              <DataEmpty>Nothing recorded yet.</DataEmpty>
            )}
          </Card>
        </div>
        <RunUnansweredPanel unanswered={run.unanswered} />
        <RunUsagePanel usage={run.usage} />
        <TelemetryBudgets
          standings={run.budgets}
          empty="No telemetry budget counts this run, or only admins and policy managers see them: they add up every agent's usage."
        />
        <RunGuardsPanel guards={run.guards} />
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-4 *:min-w-0">
          <RunActivityPanel activity={run.active} />
          <RunOverlapsPanel overlaps={run.overlaps} />
        </div>
        <RunOutcomePanel outcome={run.outcome} />
      </div>
      <PageTour tour="run" ready />
    </>
  );
}
