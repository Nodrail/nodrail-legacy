import { Card } from "@/components/app/card";
import { gapText, type RunGapDto } from "@/contracts/v1/runs";

/** The latest report of the run Nodrail refused, and what that asks for. */
export function RunRefusedNote({ refused }: { refused: RunGapDto | null }) {
  if (!refused) return null;
  return (
    <section aria-label="Refused report" data-slot="run-refused-note">
      <Card title="A report was refused">
        <p className="text-ui">
          {gapText(refused)} A gate counts only reviews that began after that.
        </p>
      </Card>
    </section>
  );
}
