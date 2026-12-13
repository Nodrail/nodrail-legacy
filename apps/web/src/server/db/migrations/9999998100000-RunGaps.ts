import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * Where a report of a run was refused, so that the reviews before it are
 * done again: `runs.unrecorded_seq` (the latest one's place), `_at`, `_code`
 * (the error's) and `_items` (the refused reports' digests, so each marks
 * the run once). Nullable columns, nothing backfilled, and a catalog change
 * only. Going down forgets the marks. Either way waits at most 3 seconds
 * for the table.
 */
const COLUMNS = {
  unrecorded_seq: "bigint",
  unrecorded_at: "timestamptz",
  unrecorded_code: "text",
  unrecorded_items: "bigint[]",
};

export class RunGaps9999998100000 implements MigrationInterface {
  transaction = false;

  async up(runner: QueryRunner) {
    const added = Object.entries(COLUMNS).map(
      ([name, type]) => `ADD COLUMN IF NOT EXISTS ${name} ${type}`,
    );
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE nodrail.runs ${added.join(", ")};
        GRANT UPDATE (${Object.keys(COLUMNS).join(", ")}) ON nodrail.runs TO nodrail_app;
      `),
    );
  }

  // TypeORM undoes a migration inside one transaction whatever `transaction`
  // says, so the limit is that transaction's.
  async down(runner: QueryRunner) {
    const dropped = Object.keys(COLUMNS).map(
      (name) => `DROP COLUMN IF EXISTS ${name}`,
    );
    await runner.query(`
      SET LOCAL lock_timeout = '3s';
      ALTER TABLE nodrail.runs ${dropped.join(", ")};
    `);
  }
}
