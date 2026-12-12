import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * What a finished step counts for, and when it came, on `run_steps`:
 *
 * - `keys`: the shared key values the step was started under (`step.keys`),
 *   written once with its first finish. A gate's count reads these, never
 *   the run's. Null: a hook that doesn't say them, so it counts for none.
 * - `arrived_at`: when the finish came, by the database's clock, which
 *   retention counts from: `finished_at` is when the hook says it finished.
 * - `undated`: true when the hook couldn't say how long ago that was. Then
 *   `finished_at` is when it came, and the step is in no time window.
 *
 * Nullable columns and no default, nothing backfilled: a catalog change
 * only, and the server before this one writes and reads as it did. The
 * table is busy, so the checks are added `NOT VALID` and validated after,
 * under a lock that lets writes go on. Run it before that server is
 * replaced; to go back, deploy the old server on this schema. Going down
 * drops what the columns held.
 */
const KEYS = `jsonb_typeof("keys") = 'object' AND length("keys"::text) <= 4096 AND NOT jsonb_path_exists("keys", '$.keyvalue() ? (!(@.key like_regex "^[a-z][a-z0-9_]{0,31}$") || @.value.type() != "string" || !(@.value like_regex "^[A-Za-z0-9][A-Za-z0-9_.:#@+-]{0,127}$"))')`;
const CHECKS = {
  run_steps_keys: `"keys" IS NULL OR ("finished_at" IS NOT NULL AND ${KEYS})`,
  run_steps_arrived: `("arrived_at" IS NULL AND "undated" IS NULL) OR "finished_at" IS NOT NULL`,
};

export class StepKeys9999998000000 implements MigrationInterface {
  // Up runs outside one transaction: each catalog change is brief on its
  // own, and each check is validated without blocking writes.
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, async () => {
      await runner.query(`
        ALTER TABLE nodrail.run_steps
          ADD COLUMN IF NOT EXISTS keys jsonb,
          ADD COLUMN IF NOT EXISTS arrived_at timestamptz,
          ADD COLUMN IF NOT EXISTS undated boolean`);
      for (const [name, rule] of Object.entries(CHECKS))
        await runner.query(`
          ALTER TABLE nodrail.run_steps DROP CONSTRAINT IF EXISTS ${name};
          ALTER TABLE nodrail.run_steps ADD CONSTRAINT ${name}
            CHECK (${rule}) NOT VALID;`);
      await runner.query(
        "GRANT UPDATE (keys, arrived_at, undated) ON nodrail.run_steps TO nodrail_app",
      );
      await runner.query(
        "GRANT SELECT (arrived_at) ON nodrail.run_steps TO nodrail_maintenance",
      );
    });
    for (const name of Object.keys(CHECKS))
      await briefly(runner, () =>
        runner.query(
          `ALTER TABLE nodrail.run_steps VALIDATE CONSTRAINT ${name}`,
        ),
      );
  }

  // TypeORM undoes a migration inside one transaction whatever
  // `transaction` says; each step is IF EXISTS, so a down that stopped
  // halfway runs again. The columns' grants go with them.
  async down(runner: QueryRunner) {
    for (const name of Object.keys(CHECKS))
      await runner.query(
        `ALTER TABLE nodrail.run_steps DROP CONSTRAINT IF EXISTS ${name}`,
      );
    await runner.query(`
      ALTER TABLE nodrail.run_steps
        DROP COLUMN IF EXISTS keys,
        DROP COLUMN IF EXISTS arrived_at,
        DROP COLUMN IF EXISTS undated`);
  }
}
