// `wait` on a run limit the control plane counts (engine level 13): the
// hook asks again until a slot is had or its seconds are up, and holds
// nothing meanwhile.
import { afterEach, describe, expect, test, vi } from "vitest";
import { POLL_AT_LEAST_MS } from "../src/shared-wait.ts";
import { connected, limit, POLICY, MACHINE } from "./support/connected-hook.ts";

afterEach(() => vi.restoreAllMocks());

const waiting = (seconds: number, fields = "") =>
  POLICY(limit(`  wait: ${seconds}\n${fields}`));

const timed = async <T>(work: Promise<T>) => {
  const began = performance.now();
  return { ...(await work), took: performance.now() - began };
};

describe("a call that finds a shared limit full", () => {
  test("gets the slot freed within its wait, and says so in its run", async () => {
    const hook = connected(waiting(4));
    await hook.shell("c1");
    setTimeout(() => void hook.outcome("c1"), 500);
    const second = await hook.shell("c2");
    expect(second.denied).toBe(false);
    expect([...hook.state.held]).toHaveLength(1);
    expect(hook.waits()).toMatchObject([
      { limits: ["heavy"], wait: 4, outcome: "admitted" },
    ]);
    const [wait] = hook.waits();
    expect(wait).toMatchObject({ waited_ms: expect.any(Number) });
    // Nothing of what it runs.
    expect(JSON.stringify(wait)).not.toContain("heavy.sh");
  });

  test("is denied when it is up, naming the holder and when its lease ends", async () => {
    const hook = connected(waiting(2));
    await hook.shell("c1");
    const denied = await timed(hook.shell("c2"));
    expect(denied.denied).toBe(true);
    expect(denied.took).toBeLessThan(3_500);
    expect(denied.stdout).toContain("the oldest is run feat/a's");
    expect(denied.stdout).toMatch(/This call waited [12] s for a slot/);
    expect(denied.stdout).toContain("retry after at most 8 min");
    expect(denied.stdout).toContain("an estimate");
    expect(hook.waits()).toMatchObject([
      { limits: ["heavy"], wait: 2, outcome: "denied" },
    ]);
    // Holding nothing, it gives nothing back.
    expect(hook.state.asked.some(({ ended }) => ended)).toBe(false);
    expect(hook.state.held.size).toBe(1);
  });

  test("makes no claim of when, from a server that doesn't say", async () => {
    const hook = connected(waiting(1));
    hook.state.retryAfter = null;
    await hook.shell("c1");
    const { stdout } = await hook.shell("c2");
    expect(stdout).toContain("can't say when a slot frees");
    expect(stdout).not.toContain("estimate");
  });

  test("without wait is denied at once, told when the lease ends", async () => {
    const hook = connected(POLICY(limit()));
    await hook.shell("c1");
    const denied = await hook.shell("c2");
    expect(hook.state.asked).toHaveLength(2);
    expect(denied.stdout).toContain("Retry after at most 8 min");
    expect(hook.waits()).toEqual([]);
  });

  test("waits only as long as the least patient limit that refuses it", async () => {
    const hook = connected(
      POLICY(
        limit("  wait: 5\n"),
        limit("", "strict").replace("./heavy.sh", "./strict.sh"),
      ),
    );
    await hook.shell("c1");
    const denied = await hook.shell("c2", "./strict.sh");
    expect(denied.denied).toBe(true);
    expect(hook.state.asked).toHaveLength(2);
  });
});

describe("how often a waiting call asks", () => {
  test("at most once a second, and not all at the same moment", async () => {
    const pauses = new Set<number>();
    const hook = connected(waiting(3));
    await hook.shell("c1");
    const before = hook.state.asked.length;
    const times: number[] = [];
    hook.state.onAsk = () => times.push(performance.now());
    await Promise.all([hook.shell("c2"), hook.shell("c3"), hook.shell("c4")]);
    const asked = hook.state.asked.slice(before);
    for (const call of new Set(asked.map(({ call }) => call))) {
      const mine = times.filter((_, i) => asked[i]!.call === call);
      expect(mine.length).toBeGreaterThan(1);
      expect(mine.length).toBeLessThanOrEqual(4);
      pauses.add(Math.round(mine[1]! - mine[0]!));
    }
    expect(pauses.size).toBeGreaterThan(1);
    expect(POLL_AT_LEAST_MS).toBeGreaterThanOrEqual(1_000);
  });

  test("another admission in the way is asked again, not taken for no answer", async () => {
    const hook = connected(waiting(4, "  unreachable: allow\n"));
    await hook.shell("c1");
    setTimeout(() => {
      hook.state.held.clear();
      hook.state.busy = 1;
    }, 300);
    const second = await hook.shell("c2");
    expect(second.denied).toBe(false);
    expect(hook.state.held.size).toBe(1);
    expect(hook.events().some(({ type }) => type === "run.unreachable")).toBe(
      false,
    );
  });
});

describe("what ends a wait early", () => {
  test("a stop: the call is refused for it at once", async () => {
    const hook = connected(waiting(8));
    await hook.shell("c1");
    setTimeout(() => (hook.state.stopped = true), 200);
    const denied = await timed(hook.shell("c2"));
    expect(denied.denied).toBe(true);
    expect(denied.stdout).toContain("enough");
    expect(denied.took).toBeLessThan(4_000);
  });

  test.each([
    ["", true],
    ["  unreachable: allow\n", false],
  ])(
    "a control plane that stops answering, as without a wait (%j)",
    async (fields, denies) => {
      const hook = connected(waiting(8, fields));
      await hook.shell("c1");
      setTimeout(() => (hook.state.down = true), 200);
      const ended = await timed(hook.shell("c2"));
      expect(ended.denied).toBe(denies);
      expect(ended.took).toBeLessThan(5_000);
      expect(hook.waits()).toMatchObject([{ outcome: "unanswered" }]);
    },
  );

  test("a last look cut short is no answer: the limit was full", async () => {
    const hook = connected(waiting(1, "  unreachable: allow\n"));
    await hook.shell("c1");
    hook.state.onAsk = (asked) => {
      if (asked > 2) hook.state.slow = 2_500;
    };
    const denied = await timed(hook.shell("c2"));
    expect(denied.denied).toBe(true);
    expect(denied.stdout).toContain("run limit heavy: 1 of 1");
    // Counted or not, its answer was lost: its place is given back.
    expect(hook.state.asked.at(-1)).toMatchObject({ ended: "call" });
    expect(denied.took).toBeLessThan(4_500);
  });
});

describe("what doesn't wait", () => {
  test("audit mode, which refuses nothing", async () => {
    const hook = connected(waiting(5), { enforce: "watch" });
    await hook.shell("c1");
    expect((await hook.shell("c2")).denied).toBe(false);
    expect(hook.state.asked).toHaveLength(2);
    expect(hook.waits()).toEqual([]);
  });

  test("a call this machine refuses itself", async () => {
    const hook = connected(
      POLICY(
        limit("  wait: 5\n").replace(
          "max_active_runs: 1",
          "max_active_runs: 5",
        ),
        MACHINE,
      ),
    );
    await hook.shell("c1");
    expect((await hook.shell("c2")).denied).toBe(true);
    expect(hook.state.asked).toHaveLength(2);
  });

  test("a Copilot patch of several files: one could wait holding another's slot", async () => {
    const files = POLICY(
      limit("  wait: 5\n").replace(
        "  command: { prefix: ./heavy.sh }\n",
        "  tool: files\n  operation: file.write\n  resource: { kind: file, match: any }\n",
      ),
    );
    const hook = connected(files, { host: "copilot" });
    const patch = (id: string, ...names: string[]) =>
      hook.send({
        sessionId: "s1",
        toolCallId: id,
        toolName: "apply_patch",
        toolArgs: JSON.stringify({
          input: [
            "*** Begin Patch",
            ...names.flatMap((name) => [`*** Add File: ${name}`, "+x"]),
            "*** End Patch",
          ].join("\n"),
        }),
      });
    await patch("c1", "a.txt");
    const denied = await timed(patch("c2", "b.txt", "c.txt"));
    expect(denied.denied).toBe(true);
    expect(denied.took).toBeLessThan(2_000);
    expect(hook.waits()).toEqual([]);
  });
});
