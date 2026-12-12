import { Card } from "@/components/app/card";
import type {
  RunUnansweredDto,
  UnansweredCallDto,
} from "@/contracts/v1/unanswered";
import { formatUtc } from "@/lib/time";
import { RunEntry, RunEntryTitle, RunList } from "./run-list";

/** What it went past: entries nothing counted, or an unconfirmed stop. */
const pastText = ({ entries }: UnansweredCallDto) =>
  entries.length
    ? `Not counted by ${entries.join(", ")}`
    : "Only whether the run was stopped or its agent paused went unconfirmed";

const countText = ({ total, calls }: RunUnansweredDto) => {
  const noun = total === 1 ? "call" : "calls";
  if (!total) return "None reported. One whose report was lost isn't listed.";
  return total > calls.length
    ? `${total} ${noun}, the last ${calls.length} received shown`
    : `${total} ${noun}`;
};

/**
 * The run's calls that went ahead while this server couldn't answer, as the
 * machine told them afterwards: its own claim, so said to be one. The last
 * received first, each with both clocks' times. Where the policy lets such
 * calls by and none was told, one quiet line says what that doesn't rule
 * out; where it lets none by, nothing.
 */
export function RunUnansweredPanel({
  unanswered,
}: {
  unanswered: RunUnansweredDto | null;
}) {
  if (!unanswered) return null;
  return (
    <section aria-label="Unanswered calls" data-slot="run-unanswered-panel">
      <Card
        title="Went ahead unanswered"
        description={
          unanswered.total
            ? "Calls the policy let by (unreachable: allow) while Nodrail couldn't be reached. The machine that ran them reported these afterwards; Nodrail didn't verify them. A call missing here may still have gone ahead."
            : "The policy lets some calls go ahead (unreachable: allow) while Nodrail can't be reached, and the machine that runs them reports them afterwards."
        }
      >
        <p
          className={
            unanswered.total ? "text-ui" : "text-ui text-muted-foreground"
          }
        >
          {countText(unanswered)}
        </p>
        {unanswered.total > 0 && (
          <RunList as="ul" aria-label="Calls" className="mt-2">
            {unanswered.calls.map((call, index) => (
              <RunEntry key={index} data-slot="run-unanswered-call">
                <RunEntryTitle>
                  <code>
                    {call.tool}.{call.operation}
                  </code>
                </RunEntryTitle>
                <small>{pastText(call)}</small>
                <small>
                  <time dateTime={call.at}>{formatUtc(call.at)}</time> by the
                  machine&apos;s clock, received{" "}
                  <time dateTime={call.receivedAt}>
                    {formatUtc(call.receivedAt)}
                  </time>
                </small>
              </RunEntry>
            ))}
          </RunList>
        )}
      </Card>
    </section>
  );
}
