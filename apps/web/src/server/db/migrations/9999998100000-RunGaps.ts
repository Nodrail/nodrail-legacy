import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * `runs.unrecorded_seq`: the place of the latest step or change the server
 * refused because no row can hold it, so that no review begun before it
 * opens a gate. A nullable column, nothing backfilled, and a catalog change
 * only. Going down forgets the marks.
 */
export class RunGaps9999998100000 implements MigrationInterface {
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE nodrail.runs ADD COLUMN IF NOT EXISTS unrecorded_seq bigint;
        GRANT UPDATE (unrecorded_seq) ON nodrail.runs TO nodrail_app;
      `),
    );
  }

  async down(runner: QueryRunner) {
    await runner.query(
      "ALTER TABLE nodrail.runs DROP COLUMN IF EXISTS unrecorded_seq",
    );
  }
}
