// RunKeys replaces the built-in issue key with declared keys. It runs on a
// fresh database, where RunIssueKey (now a no-op) added nothing, and on one
// where RunIssueKey once ran (never a production one): there the issue_key
// columns, checks and indexes are dropped and nothing is copied. Down goes
// back to before keys, and up runs again.
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { RunKeys9999997400000 } from "@/server/db/migrations/9999997400000-RunKeys";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

const TABLES = [
  "active_sessions",
  "pr_outcomes",
  "reported_events",
  "run_sessions",
  "runs",
];

test(
  "keys on a fresh database and on one where the issue key ran, which is dropped, and back down",
  () =>
    withMigrationScratch(
      `${backendTestDatabase().database}_keys`,
      [RunKeys9999997400000],
      async ({ owner, seed, ownerUrl }) => {
        /** Each table's column of that name: its check, index and default. */
        const shape = async (column: "keys" | "issue_key") =>
          seed.query(
            `SELECT c.table_name, c.is_nullable, c.column_default,
                    (SELECT convalidated FROM pg_constraint
                     WHERE conname = c.table_name || $2) AS checked,
                    (SELECT i.indexdef FROM pg_indexes i
                     WHERE i.schemaname = 'nodrail'
                       AND i.indexname = c.table_name || $3) AS indexed
             FROM information_schema.columns c
             WHERE c.table_schema = 'nodrail' AND c.column_name = $1
               AND c.table_name <> 'run_steps' -- StepKeys, a later migration
             ORDER BY c.table_name`,
            [
              column,
              column === "keys" ? "_keys" : "_issue_key",
              column === "keys" ? "_by_keys" : "_by_issue",
            ],
          );
        const keyed = TABLES.map((table) => ({
          table_name: table,
          is_nullable: "NO",
          column_default: "'{}'::jsonb",
          checked: true,
          indexed: expect.stringContaining("USING gin (keys jsonb_path_ops)"),
        }));
        const leftovers = () =>
          seed.query(
            `SELECT conname FROM pg_constraint WHERE conname LIKE '%\\_issue\\_key'
             UNION ALL
             SELECT indexname FROM pg_indexes
             WHERE schemaname = 'nodrail' AND indexname LIKE '%\\_by\\_issue'`,
          );
        const [grants] = await seed.query(
          `SELECT has_column_privilege('nodrail_app', 'nodrail.runs', 'keys', 'UPDATE') AS runs,
                  has_column_privilege('nodrail_app', 'nodrail.active_sessions', 'keys', 'UPDATE') AS sessions`,
        );

        // A fresh database: keys, and nothing of the issue key.
        expect(await shape("keys")).toEqual(keyed);
        expect(await shape("issue_key")).toEqual([]);
        expect(grants).toEqual({ runs: true, sessions: true });

        // Down: no keys at all, and nothing of the issue key comes back.
        revertMigrationsThrough(ownerUrl, "RunKeys");
        expect(await shape("keys")).toEqual([]);
        expect(await shape("issue_key")).toEqual([]);

        // Where RunIssueKey once ran: its columns, checks and indexes, and
        // rows that named an issue.
        for (const table of TABLES)
          await seed.query(`
            ALTER TABLE nodrail.${table} ADD COLUMN issue_key text;
            ALTER TABLE nodrail.${table} ADD CONSTRAINT ${table}_issue_key
              CHECK (issue_key ~ '^[A-Za-z][A-Za-z0-9_.-]{0,62}[A-Za-z0-9]$');
            CREATE INDEX ${table}_by_issue ON nodrail.${table} (workspace_id, issue_key)
              WHERE issue_key IS NOT NULL;
          `);
        await seed.query("SET session_replication_role = replica");
        await seed.query(
          `INSERT INTO nodrail.reported_events
             (workspace_id, environment_id, user_id, kind, trace_id, span_id,
              project, host, run_event, run, occurred_at, issue_key)
           SELECT $1, $2, $3, 'run.event', md5(i::text), substr(md5(i::text), 1, 16),
                  'acme/app', 'claude-code', 'step.finished', repeat('a', 32), now(),
                  CASE WHEN i % 2 = 0 THEN 'ENG-' || i END
           FROM generate_series(1, 20) i`,
          [randomUUID(), randomUUID(), randomUUID()],
        );
        await seed.query("SET session_replication_role = origin");
        expect(await leftovers()).toHaveLength(TABLES.length * 2);

        await owner.runMigrations();
        expect(await shape("keys")).toEqual(keyed);
        expect(await shape("issue_key")).toEqual([]);
        expect(await leftovers()).toEqual([]);
        // The rows are kept, and no issue was copied into their keys.
        expect(
          await seed.query(
            `SELECT count(*)::int AS kept,
                    count(*) FILTER (WHERE keys = '{}')::int AS bare
             FROM nodrail.reported_events`,
          ),
        ).toEqual([{ kept: 20, bare: 20 }]);

        // Down and up again: each safe to run twice over. Only RunKeys was
        // applied again above, so only it is undone.
        await owner.undoLastMigration();
        expect(await shape("keys")).toEqual([]);
        await owner.runMigrations();
        expect(await shape("keys")).toEqual(keyed);
      },
    ),
  120_000,
);
