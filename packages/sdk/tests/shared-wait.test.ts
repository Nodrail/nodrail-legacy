// `wait` on a run limit the control plane counts (engine level 13): the
// hook asks again until a slot is had or its seconds are up, and holds
// nothing meanwhile.
import { afterEach, describe, expect, test, vi } from "vitest";
import type { RunLimit } from "../src/coordination-rules.ts";
import { askWaiting, POLL_AT_LEAST_MS } from "../src/shared-wait.ts";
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
    // One time for the lease's end, not a second one rounded otherwise.
    expect(denied.stdout).toContain("turn ends, else when its lease runs out.");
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
  test("chance spreads the tries over a second more", async () => {
    const random = vi.spyOn(Math, "random");
    const pauseAt = async (chance: number) => {
      random.mockReturnValue(chance);
      const asked: number[] = [];
      await askWaiting(async () => {
        asked.push(performance.now());
        return asked.length > 1 ? { admitted: true } : { full: "heavy" };
      }, [{ id: "heavy", max: 1, wait: 5 } as RunLimit]);
      return asked[1]! - asked[0]!;
    };
    try {
      expect(await pauseAt(0)).toBeLessThan(1_500);
      expect(await pauseAt(0.9)).toBeGreaterThan(1_800);
    } finally {
      random.mockRestore();
    }
  });

  test("at most once a second each", async () => {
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
      expect(mine[1]! - mine[0]!).toBeGreaterThan(950);
    }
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

  test("one still in the way at its end: denied for the full limit, with the holder", async () => {
    const hook = connected(waiting(2, "  unreachable: allow\n"));
    await hook.shell("c1");
    setTimeout(() => (hook.state.busy = 9), 300);
    const second = await hook.shell("c2");
    expect(second.denied).toBe(true);
    expect(second.stdout).toContain("feat/a");
    expect(second.stdout).not.toContain("Counted elsewhere");
  });
});

describe("a first look that finds another admission in the way", () => {
  test("is a try like any other: asked again within its wait", async () => {
    const hook = connected(waiting(4));
    hook.state.busy = 1;
    const call = await hook.shell("c1");
    expect(call.denied).toBe(false);
    expect(hook.state.asked).toHaveLength(2);
    expect(hook.waits()).toMatchObject([
      { limits: ["heavy"], wait: 4, outcome: "admitted" },
    ]);
  });

  test("is waited for, said as a 503 too", async () => {
    const hook = connected(waiting(4, "  unreachable: allow\n"));
    Object.assign(hook.state, { busy: 1, busyPlainly: true });
    const call = await hook.shell("c1");
    expect(call.denied).toBe(false);
    expect(hook.state.held.size).toBe(1);
    expect(hook.waits()).toMatchObject([{ outcome: "admitted" }]);
  });

  test("waits the least of the limits that may be in the way", async () => {
    const hook = connected(
      POLICY(limit("  wait: 8\n"), limit("  wait: 2\n", "brief")),
    );
    hook.state.busy = 99;
    const call = await timed(hook.shell("c1"));
    expect(call.denied).toBe(true);
    expect(call.took).toBeLessThan(3_500);
    expect(hook.waits()).toMatchObject([{ wait: 2, outcome: "denied" }]);
  });

  test("finds it full next, and waits on for the slot", async () => {
    const hook = connected(waiting(5));
    await hook.shell("c1");
    hook.state.busy = 1;
    setTimeout(() => hook.state.held.clear(), 2_500);
    expect((await hook.shell("c2")).denied).toBe(false);
  });

  test("still in the way when its wait is up: denied as busy, though unreachable: allow", async () => {
    const hook = connected(waiting(2, "  unreachable: allow\n"));
    hook.state.busy = 99;
    const call = await timed(hook.shell("c1"));
    expect(call.denied).toBe(true);
    expect(call.stdout).toContain("Counted elsewhere. Retry.");
    expect(call.took).toBeGreaterThan(1_000);
    expect(call.took).toBeLessThan(3_500);
    expect(hook.waits()).toMatchObject([
      { limits: ["heavy"], wait: 2, outcome: "denied" },
    ]);
  });

  test("denies at once without wait, also when only a limit it doesn't match waits", async () => {
    const hook = connected(
      POLICY(
        limit(),
        limit("  wait: 5\n", "other").replace("./heavy.sh", "./other.sh"),
      ),
    );
    hook.state.busy = 1;
    expect((await hook.shell("c1")).denied).toBe(true);
    expect(hook.state.asked).toHaveLength(1);
    expect(hook.waits()).toEqual([]);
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

  test("too many requests: denied, and told so", async () => {
    const hook = connected(waiting(8, "  unreachable: allow\n"));
    await hook.shell("c1");
    setTimeout(() => (hook.state.tooMany = true), 200);
    const denied = await timed(hook.shell("c2"));
    expect(denied.denied).toBe(true);
    expect(denied.stdout).toContain("too many times in the last minute");
    expect(denied.stdout).not.toContain("Restore connectivity");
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
  test("a call without the value a limit says to deny: none will come", async () => {
    const hook = connected(waiting(5));
    hook.state.missing = true;
    expect((await hook.shell("c1")).denied).toBe(true);
    expect(hook.state.asked).toHaveLength(1);
    expect(hook.waits()).toEqual([]);
  });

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
