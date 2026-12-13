// `wait` on a run limit only a control plane counts: engine level 13, so an
// older hook refuses the policy instead of denying at once what it says may
// wait. A limit a hook can count itself keeps the level it had, 12.
import { describe, expect, test } from "vitest";
import { compilePolicies, usesLevel13 } from "../src/yaml.ts";

const compiled = (level: number, fields: string) =>
  compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: ${level}
- run_limit: Heavy suites
  id: heavy
  max_active_runs: 2
${fields}`,
    },
  ]);
const CALLS = "  count: calls\n  command: { prefix: pnpm test }\n";

describe.each([
  ["runs across the project", "  across: project\n  count: runs\n"],
  ["runs across the environment", "  across: environment\n"],
  ["calls across the environment", `  across: environment\n${CALLS}`],
])("a limit that counts %s", (_, fields) => {
  test("waits from engine level 13 on", () => {
    const result = compiled(13, `${fields}  wait: 5\n`);
    expect(result.ok ? [] : result.issues).toEqual([]);
    expect(result.ok && usesLevel13(result.document)).toBe(true);
    const older = compiled(12, `${fields}  wait: 5\n`);
    expect(older.ok ? "compiled" : older.issues[0]?.message).toContain(
      "needs required_engine_version: 13",
    );
  });

  test("uses no level 13 without it", () => {
    const result = compiled(12, fields);
    expect(result.ok && usesLevel13(result.document)).toBe(false);
  });
});

test("a limit a hook can count itself waits from engine level 12 on, as before", () => {
  for (const across of ["project", "machine"]) {
    const result = compiled(12, `  across: ${across}\n${CALLS}  wait: 5\n`);
    expect(result.ok && usesLevel13(result.document)).toBe(false);
    expect(result.ok).toBe(true);
  }
});

test("a limit that only warns still can't wait", () => {
  const result = compiled(
    13,
    `  across: environment\n${CALLS}  mode: warn\n  wait: 5\n`,
  );
  expect(result.ok ? "compiled" : result.issues[0]?.message).toContain(
    "never holds a call",
  );
});
