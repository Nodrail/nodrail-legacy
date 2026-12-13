// Plan's note on a gate that reads a run's key with nothing about the code.
import { compilePolicies } from "@nodrail/sdk/yaml";
import { expect, test } from "vitest";
import { keyOnlyNotes } from "../src/contracts/key-gates.ts";

const notes = (requires: string[]) => {
  const compiled = compilePolicies([
    {
      name: "r.yaml",
      text: `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: ["branch:([A-Z]+-\\\\d+)"] }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
- gate: Shipped before a push
  command: { prefix: git push }
  requires:
${requires.map((need) => `    - ${need}`).join("\n")}
`,
    },
  ]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled));
  return keyOnlyNotes(compiled.document);
};

const KEYED = "{ query: shipped, per: key.issue }";

test("a gate on a key alone is noted", () => {
  expect(notes([KEYED])).toEqual([
    expect.stringContaining(
      'Gate "Shipped before a push" reads this run\'s issue, not the code',
    ),
  ]);
  expect(notes([KEYED, "{ agent: reviewer, verdict: ship }"])).toHaveLength(1);
});

test("one with a requirement on the code isn't, nor one that reads no key", () => {
  for (const code of [
    "{ agent: reviewer, verdict: ship, since: [dev] }",
    "{ agent: reviewer, verdict: ship, subject: revision }",
  ])
    expect(notes([KEYED, code]), code).toEqual([]);
  expect(notes(["{ query: shipped }"])).toEqual([]);
});
