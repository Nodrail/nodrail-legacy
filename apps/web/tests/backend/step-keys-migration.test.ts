// StepKeys on a database with steps in it: nothing is lost or rewritten, the
// server before it still writes as it did, up runs again from wherever it
// stopped, and down goes back with only the new columns removed.
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { StepKeys9999998000000 } from "@/server/db/migrations/9999998000000-StepKeys";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

const NAME = "StepKeys";

test(
  "upgrades a database with steps, again from halfway, and goes back down",
  () =>
    withMigrationScratch(
      `${backendTestDatabase().database}_step_keys`,
      [StepKeys9999998000000],
      async ({ owner, seed, ownerUrl }) => {
        /** The table's columns, checks and grants. */
        const shape = () =>
          seed.query(
            `SELECT 'column' AS kind, column_name || ' ' || data_type || ' ' || is_nullable AS what
             FROM information_schema.columns
             WHERE table_schema = 'nodrail' AND table_name = 'run_steps'
           UNION ALL
           SELECT 'constraint', conname || ' ' || convalidated || ' ' || pg_get_constraintdef(oid)
             FROM pg_constraint WHERE conrelid = 'nodrail.run_steps'::regclass
           UNION ALL
           SELECT 'grant', grantee || ' ' || privilege_type || ' ' || column_name
             FROM information_schema.column_privileges
             WHERE table_schema = 'nodrail' AND table_name = 'run_steps'
               AND grantee IN ('nodrail_app', 'nodrail_maintenance', 'nodrail_member_read')
           ORDER BY 1, 2`,
          );
        const [workspace, run, host] = [1, 2, 3].map(() => randomUUID());
        /** A finished step, as the server before this one writes it. */
        const step = async (
          key: string,
          more: Record<string, unknown> = {},
        ) => {
          const row = {
            workspace_id: workspace,
            run_id: run,
            installation_id: host,
            step_key: key,
            agent: "reviewer",
            finished_at: "2026-12-01T10:00:00Z",
            finished_seq: 1,
            verdict: "ship",
            ...more,
          };
          const names = Object.keys(row);
          await seed.query("SET session_replication_role = replica");
          try {
            await seed.query(
              `INSERT INTO nodrail.run_steps (${names.join(", ")})
             VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`,
              Object.values(row),
            );
          } finally {
            await seed.query("SET session_replication_role = origin");
          }
        };
        /** Every step, with the transaction that last wrote its row. */
        const steps = () =>
          seed.query(
            `SELECT step_key, finished_at, verdict, xmin::text AS written
           FROM nodrail.run_steps ORDER BY step_key`,
          );
        const after = await shape();

        revertMigrationsThrough(ownerUrl, NAME);
        const before = await shape();
        expect(before).not.toEqual(after);
        await step("old-1");
        await step("old-2");
        const kept = await steps();

        // Up, over a run that stopped after one column, then up again with
        // nothing left to do. No row is written again.
        await seed.query("ALTER TABLE nodrail.run_steps ADD COLUMN keys jsonb");
        await owner.runMigrations();
        expect(await shape()).toEqual(after);
        const again = owner.createQueryRunner();
        await new StepKeys9999998000000()
          .up(again)
          .finally(() => again.release());
        expect(await shape()).toEqual(after);
        expect(await steps()).toEqual(kept);

        // The server before it names no new column, and writes as it did.
        await step("old-3");
        await step("new-1", { keys: '{"issue":"ENG-1"}', undated: true });
        for (const keys of ['["ENG-1"]', '{"Issue":"x"}', '{"issue":1}'])
          await expect(step("bad", { keys })).rejects.toThrow(/run_steps_keys/);
        const all = await steps();

        revertMigrationsThrough(ownerUrl, NAME);
        expect(await shape()).toEqual(before);
        expect(await steps()).toEqual(all);
      },
    ),
  120_000,
);
