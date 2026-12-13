// RunGaps adds nullable columns and takes them away again, each safe to run
// twice, and neither waits long for a table someone else is reading.
import { expect, test } from "vitest";
import { RunGaps9999998100000 } from "@/server/db/migrations/9999998100000-RunGaps";
import {
  backendTestDatabase,
  withMigrationScratch,
} from "../support/local-stack";

test(
  "up and down again, and neither waits past its limit for the table",
  () =>
    withMigrationScratch(
      `${backendTestDatabase().database}_gaps`,
      [RunGaps9999998100000],
      async ({ owner, seed }) => {
        const columns = async () => {
          const [row]: { n: number }[] = await seed.query(
            `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_schema = 'nodrail' AND table_name = 'runs'
             AND column_name LIKE 'unrecorded%'`,
          );
          return row?.n;
        };
        const migration = new RunGaps9999998100000();
        const runner = owner.createQueryRunner();
        const down = async () => {
          await runner.startTransaction();
          try {
            await migration.down(runner);
            await runner.commitTransaction();
          } catch (error) {
            await runner.rollbackTransaction();
            throw error;
          }
        };
        const whileRead = async (work: () => Promise<void>) => {
          await seed.startTransaction();
          await seed.query("SELECT 1 FROM nodrail.runs LIMIT 1");
          await expect(work()).rejects.toThrow("lock timeout");
          await seed.rollbackTransaction();
        };
        try {
          await whileRead(down);
          expect(await columns()).toBe(4);
          await down();
          await down();
          expect(await columns()).toBe(0);
          await whileRead(() => migration.up(runner));
          expect(await columns()).toBe(0);
          await migration.up(runner);
          await migration.up(runner);
          expect(await columns()).toBe(4);
        } finally {
          await runner.release();
        }
      },
    ),
  60_000,
);
