// What a policy needs of the control plane it is published to: one feature
// per file, and a server that doesn't list one isn't given the policy. The
// level 13 ones are said to be needed here, whatever a policy says.
import { afterEach, expect, test, vi } from "vitest";
import { CONTROL_PLANE_FEATURES } from "@nodrail/sdk/protocol";
import { unservedFeature } from "../src/setup/connect-features.ts";
import { NEEDED_FEATURES } from "../src/setup/server-features/index.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const uses = vi.hoisted(() => ({
  verified: false,
  wait: false,
  hostRun: false,
}));
vi.mock("@nodrail/sdk/yaml", async (original) => {
  const yaml = await original<typeof import("@nodrail/sdk/yaml")>();
  return {
    ...yaml,
    usesVerifiedHistory: () => uses.verified,
    usesSharedWait: () => uses.wait,
    usesLevel13: () => uses.verified || uses.wait,
    usesHostRunConnection: () => uses.hostRun,
  };
});
afterEach(() => {
  Object.assign(uses, { verified: false, wait: false, hostRun: false });
});

const PLAIN = `- required_engine_version: 13
- rule: Push
  command: { prefix: git push }
  effect: allow
`;

/** A limit a control plane counts, whose full calls wait. */
const WAITS = `${PLAIN}- run_limit: Suites
  id: suites
  max_active_runs: 1
  count: calls
  command: { prefix: pnpm test }
  wait: 5
`;

/** What a server from before this one says: today's list, or none at all. */
const OLDER = [{ features: [...CONTROL_PLANE_FEATURES] }, {}];

test.each([
  ["evidence.keyed", PLAIN, "verified"],
  ["limit.retry_after", WAITS, null],
] as const)(
  "a policy that needs %s isn't published to a server without it",
  async (feature, policy, use) => {
    for (const live of OLDER)
      expect(await unservedFeature(PLAIN, async () => live)).toBeNull();
    if (use) uses[use] = true;
    const without = OLDER.map((live) => ({
      features: [...(live.features ?? []), "limit.calls"],
    }));
    for (const live of without)
      expect(await unservedFeature(policy, async () => live)).toContain(
        `it doesn't list ${feature}`,
      );
    expect(
      await unservedFeature(policy, async () => ({
        features: [feature, "limit.calls"],
      })),
    ).toBeNull();
  },
);

test("a server that lists some of what a policy needs is refused for the rest", async () => {
  uses.verified = true;
  expect(
    await unservedFeature(WAITS, async () => ({
      features: ["evidence.keyed", "limit.calls"],
    })),
  ).toContain("it doesn't list limit.retry_after");
});

test("each refusal names its feature, which isn't one every server reads", () => {
  for (const { feature, refusal } of NEEDED_FEATURES) {
    expect(refusal).toContain(`it doesn't list ${feature}`);
    expect(CONTROL_PLANE_FEATURES as readonly string[]).not.toContain(feature);
  }
});

test("a lock asks for level 13 only once the policy or a connection uses it", async () => {
  const engine = async (connections = "") => {
    const p = await locked({
      ...RESOURCES,
      "nodrail.yaml": RESOURCES["nodrail.yaml"] + connections,
      "policies/base.yaml": PLAIN,
    });
    return /^engine: (\d+)$/m.exec(p.read("nodrail.lock.yaml"))?.[1];
  };
  const remote = `connections:
  docs:
    url: https://mcp.example.com/mcp
    operations: { search: {} }
`;
  expect(await engine()).toBe("5");
  expect(await engine(remote)).toBe("9");
  uses.hostRun = true;
  expect(await engine(remote)).toBe("13");
  Object.assign(uses, { hostRun: false, wait: true });
  expect(await engine()).toBe("13");
});
