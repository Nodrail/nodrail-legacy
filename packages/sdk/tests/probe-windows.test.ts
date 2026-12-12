// Temporary, removed before review: what hooks writing side by side meet.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

test("probe", async () => {
  const source = (file: string) =>
    JSON.stringify(
      pathToFileURL(join(import.meta.dirname, "../src", file)).href,
    );
  const totals: Record<string, number> = {};
  for (let round = 0; round < 8; round += 1) {
    const root = mkdtempSync(join(tmpdir(), "nodrail-probe-"));
    const writer = join(root, "writer.mts");
    writeFileSync(
      writer,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const seen: Record<string, number> = {};
const count = (what: string) => { seen[what] = (seen[what] ?? 0) + 1; };
const [, , home, name] = process.argv;
const where = () => new Error().stack!.includes("change") ? "change" : "look";
for (const step of ["readFileSync", "renameSync", "statSync"] as const) {
  const real = fs[step] as any;
  (fs as any)[step] = (...args: any[]) => {
    const path = String(args[step === "renameSync" ? 1 : 0]);
    if (!/reach.[0-9a-f]{16}\\.json$/.test(path)) return real(...args);
    try {
      const value = real(...args);
      if (step === "readFileSync") {
        const now = Date.now();
        const ahead = Object.values(JSON.parse(value).clear as Record<string, number>).map((at) => at - now).filter((ms) => ms > 0);
        if (ahead.length) count("ahead in " + where() + " by " + Math.max(...ahead) + " ms");
      }
      return value;
    } catch (error) {
      if ((error as any).code !== "ENOENT") count(step + " " + (error as any).code + " in " + where());
      throw error;
    }
  };
}
syncBuiltinESMExports();
const { reachOf } = await import(${source("hook-unreachable.ts")});
const { compilePolicies } = await import(${source("yaml.ts")});
const compiled = compilePolicies([{ name: "rules.yaml", text: ${JSON.stringify(`- required_engine_version: 11
- budget: Shared publishing
  id: daily
  count: { tool: outbox, operation: publish }
  limit: 5
  per: day
  timezone: UTC
  across: environment
  unreachable: allow
`)} }]);
if (!compiled.ok) throw new Error("policy");
const reach = reachOf(compiled.document, { home, url: "x" })!;
for (let n = 0; n < 40; n += 1) {
  if (!reach.told(name + "-" + n, true)) count("not kept");
  if (n % 5 === 0) reach.unanswered();
}
process.stdout.write(JSON.stringify(seen));
`,
    );
    const results = await Promise.all(
      ["a", "b", "c", "d"].map(
        (name) =>
          new Promise<Record<string, number>>((done, failed) =>
            execFile(
              process.execPath,
              ["--import", "tsx", writer, root, name],
              { cwd: join(import.meta.dirname, "..") },
              (error, stdout) =>
                error ? failed(error) : done(JSON.parse(stdout)),
            ),
          ),
      ),
    );
    for (const result of results)
      for (const [what, times] of Object.entries(result))
        totals[what] = (totals[what] ?? 0) + times;
    rmSync(root, { recursive: true, force: true });
  }
  // Always fails, so that CI shows what was met.
  expect(`${process.platform} ${JSON.stringify(totals)}`).toBe("");
}, 120_000);
