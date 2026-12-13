// When git doesn't say the branch in time, nobody knows which issue a folder
// is on: a step there counts for none, and a gate that reads the key holds.
import { expect, test, vi } from "vitest";
import { compilePolicies } from "../src/compile";
import { keyProblems, unkeyedHere } from "../src/hook-keys";
import type { RunEvent } from "../src/runs";

vi.mock("../src/run-key.ts", async (original) => ({
  ...(await original<object>()),
  currentBranch: () => {
    throw new Error("git didn't answer within 5 s");
  },
}));

const document = (from: string) => {
  const compiled = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [${from}] }
      team: { from: ["env:TEAM"] }
`,
    },
  ]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};
const BRANCH = `"branch:([A-Z]+-\\\\d+)"`;
const pinned: RunEvent[] = [
  ["issue", "ENG-1"],
  ["team", "core"],
].map(([name, value]) => ({
  type: "run.key",
  at: "2026-12-13T10:00:00.000Z",
  name: name!,
  value: value!,
  source: "env:TEAM",
}));

test("a step in a folder whose branch can't be read counts for no value of that key", () => {
  const here = { cwd: ".", env: { TEAM: "core" } };
  expect(unkeyedHere(here, pinned, document(BRANCH))).toEqual(["issue"]);
});

test("a gate on the key holds there and says why", () => {
  const problem = keyProblems(
    { cwd: ".", env: { TEAM: "core" } },
    pinned,
    document(BRANCH),
  );
  expect(problem("issue")).toContain("git didn't answer within 5 s");
  expect(problem("team")).toBeNull();
});
