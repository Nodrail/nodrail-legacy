// A project that pins its workspace's keys: in an outage, a call goes ahead
// only on an answer the control plane signed for it less than 30 seconds
// ago, whatever the files on the machine say.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { reachOf } from "../src/hook-unreachable.ts";
import { STOP_GRACE_MS, type SignedAnswer } from "../src/signed-answer.ts";
import { standingOf, thisMoment } from "../src/signed-reach.ts";
import { signAnswer } from "../src/signed-answer.ts";
import { compilePolicies } from "../src/yaml.ts";
import { connected, limit, POLICY } from "./support/connected-hook.ts";
import { keyPair } from "./support/signing-key.ts";

afterEach(() => void vi.useRealTimers());

const ALLOWED = POLICY(limit("  unreachable: allow\n"));
const UNCONFIRMED = "wasn't confirmed in the last 30 seconds";
const key = keyPair();

/** A connected clone that pins the server's key, after one call let in. */
async function pinned(pins: readonly string[] = [key.publicKey]) {
  const hook = connected(ALLOWED, { pins });
  hook.state.signs = key;
  const kept = () => JSON.parse(readFileSync(hook.reach, "utf8"));
  const rewrite = (change: (known: ReturnType<typeof kept>) => object) =>
    writeFileSync(hook.reach, JSON.stringify(change(kept())));
  const first = await hook.shell("c1", "ls");
  return { ...hook, first, kept, rewrite };
}

/** The time a clock set forward or back reads. */
function clockBy(ms: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

const ABOUT = {
  workspace: "example",
  environment: "dev",
  project: null,
  host: "h",
  run: "r",
  session: "s",
  agent: "main",
  policy: "p",
  revision: "v",
};

describe("with the workspace's key pinned, in an outage", () => {
  test("a call goes ahead on the signed answer", async () => {
    const { first, state, shell, last } = await pinned();
    expect(first.denied).toBe(false);
    expect(last()).toMatchObject({ signed: "1" });
    state.down = true;
    expect((await shell("c2")).denied).toBe(false);
  });

  test("not past its 30 seconds, though every local time was rewritten", async () => {
    const { state, shell, rewrite } = await pinned();
    state.down = true;
    clockBy(STOP_GRACE_MS + 1_000);
    rewrite((known) => ({
      signed: Object.fromEntries(
        Object.entries(known.signed as Record<string, object>).map(
          ([ref, each]) => [ref, { ...each, ...thisMoment() }],
        ),
      ),
    }));
    const { denied, stdout } = await shell("c2", "ls");
    expect(denied).toBe(true);
    expect(stdout).toContain("the control plane can't be reached");
  });

  test("a forged unsigned time says nothing", async () => {
    const { state, shell, rewrite, kept } = await pinned();
    const [ref] = Object.keys(kept().signed)[0]!.split(":");
    state.down = true;
    rewrite(() => ({ clear: { [ref!]: Date.now() } }));
    expect((await shell("c2", "ls")).stdout).toContain(UNCONFIRMED);
  });

  test("nor an answer a key nobody pinned signed", async () => {
    const { state, shell, rewrite } = await pinned();
    state.down = true;
    rewrite((known) => ({
      signed: Object.fromEntries(
        Object.entries(known.signed as Record<string, { token: string }>).map(
          ([ref, each]) => {
            const [, body] = each.token.split(".");
            const said = JSON.parse(
              Buffer.from(body!, "base64url").toString(),
            ) as SignedAnswer;
            const { iat: _, exp: __, ...about } = said;
            const token = signAnswer({ ...about, at: new Date() }, keyPair());
            return [ref, { ...each, token }];
          },
        ),
      ),
    }));
    expect((await shell("c2", "ls")).stdout).toContain(UNCONFIRMED);
  });

  test("another session's answer, copied, says nothing of this one", async () => {
    const { state, shell, rewrite } = await pinned();
    await shell("c2", "ls", { session_id: "s2" });
    state.down = true;
    rewrite((known) => {
      const [one, two] = Object.keys(known.signed);
      return {
        signed: { [one!]: known.signed[two!], [two!]: known.signed[one!] },
      };
    });
    expect((await shell("c3", "ls")).denied).toBe(true);
    expect((await shell("c4", "ls", { session_id: "s2" })).denied).toBe(true);
  });

  test("a stop said since wins over every session's earlier answer", async () => {
    const { state, shell, kept } = await pinned();
    await shell("c2", "ls", { session_id: "s2" });
    state.stopped = true;
    expect((await shell("c3", "ls")).denied).toBe(true);
    // Nor are they left in the file, for when its marker is gone.
    expect(kept().signed ?? {}).toEqual({});
    state.down = true;
    expect((await shell("c4", "ls")).denied).toBe(true);
    expect((await shell("c5", "ls", { session_id: "s2" })).denied).toBe(true);
  });

  test("a stop's marker is enough, with the shared file put back as it was", async () => {
    const { state, shell, kept, rewrite } = await pinned();
    const before = kept();
    state.stopped = true;
    expect((await shell("c2", "ls")).denied).toBe(true);
    state.down = true;
    rewrite(() => before);
    const { denied, stdout } = await shell("c3", "ls");
    expect(denied).toBe(true);
    expect(stdout).toContain(UNCONFIRMED);
  });

  test("an answer asked for before a stop was said doesn't count, though it came after", () => {
    const home = mkdtempSync(join(tmpdir(), "nodrail-signed-"));
    let now = 1_800_000_000_000;
    const about = { ...ABOUT, session: "s" };
    const told = (at: number) => {
      const token = signAnswer(
        { ...about, answer: "clear", at: new Date(at) },
        key,
      );
      reach.told("run", true, at, { token, session: "s", up: thisMoment().up });
    };
    const compiled = compilePolicies([{ name: "rules.yaml", text: ALLOWED }]);
    if (!compiled.ok) throw new Error("policy");
    const reach = reachOf(compiled.document, { home, url: "x" }, () => now, [
      key.publicKey,
    ])!;
    told(now);
    expect(reach.standing("run", about)).toBe("clear");
    const asked = now + 100;
    now += 500;
    reach.told("run", false);
    now += 100;
    told(asked);
    expect(reach.standing("run", about)).toBe("none");
    now += 1_500;
    told(now);
    expect(reach.standing("run", about)).toBe("clear");
    // Every other change of the file leaves the signed answers in it.
    reach.unanswered();
    expect(reach.standing("run", about)).toBe("clear");
    rmSync(home, { recursive: true, force: true });
  });

  test("an answer stamped ahead of the clock is dropped, so never counts later", () => {
    const home = mkdtempSync(join(tmpdir(), "nodrail-signed-"));
    let now = 1_800_000_000_000;
    const compiled = compilePolicies([{ name: "rules.yaml", text: ALLOWED }]);
    if (!compiled.ok) throw new Error("policy");
    const reach = reachOf(compiled.document, { home, url: "x" }, () => now, [
      key.publicKey,
    ])!;
    const at = now + 20_000;
    const token = signAnswer(
      { ...ABOUT, answer: "clear", at: new Date(at) },
      key,
    );
    reach.told("run", true, at, { token, session: "s", up: thisMoment().up });
    // Any change of the file reads it first, and drops what is ahead.
    reach.unanswered();
    now = at + 1;
    expect(reach.standing("run", ABOUT)).toBe("none");
    rmSync(home, { recursive: true, force: true });
  });

  test("a clock set back doesn't make the answer younger", async () => {
    const { state, shell } = await pinned();
    state.down = true;
    clockBy(-STOP_GRACE_MS);
    expect((await shell("c2", "ls")).denied).toBe(true);
  });

  test("a clock far from the server's dates nothing: blocked, saying so", async () => {
    const hook = connected(ALLOWED, { pins: [key.publicKey] });
    hook.state.signs = key;
    hook.state.signsAs = { at: new Date(Date.now() - 12_000) };
    expect((await hook.shell("c1", "ls")).denied).toBe(false);
    hook.state.down = true;
    const { denied, stdout } = await hook.shell("c2", "ls");
    expect(denied).toBe(true);
    expect(stdout).toContain("this machine's clock");
  });
});

describe("what the control plane's own answer must be", () => {
  test("signed by a key nobody pinned: refused, told to run apply", async () => {
    const { first, state } = await pinned([keyPair().publicKey]);
    expect(state.asked).toHaveLength(1);
    expect(first.denied).toBe(true);
    expect(first.stdout).toContain("doesn't pin");
    expect(first.stdout).toContain("nodrail apply");
  });

  test("refused for its key after the server counted it: its place is given back", async () => {
    const {
      last,
      shell,
      state: server,
    } = connected(ALLOWED, {
      pins: [keyPair().publicKey],
    });
    server.signs = key;
    expect((await shell("c1")).denied).toBe(true);
    expect(last()).toMatchObject({ ended: "call" });
  });

  test("a stop it says is kept, whoever signed it", async () => {
    const { state, shell } = await pinned();
    state.signs = keyPair();
    state.stopped = true;
    expect((await shell("c2", "ls")).denied).toBe(true);
    state.down = true;
    expect((await shell("c3", "ls")).stdout).toContain(UNCONFIRMED);
  });

  test.each([
    ["another run", { run: "0".repeat(32) }],
    ["another host", { host: "0".repeat(32) }],
    ["another project", { project: "5f3a2f5e-6f0c-4a52-9b8e-0a2f2f6f1a11" }],
    ["another policy", { policy: "0".repeat(64) }],
    ["a stop the reply doesn't say", { answer: "stopped" as const }],
  ])("signed for %s: refused", async (_label, signsAs) => {
    const hook = connected(ALLOWED, { pins: [key.publicKey] });
    hook.state.signs = key;
    hook.state.signsAs = signsAs;
    const { denied, stdout } = await hook.shell("c1", "ls");
    expect(denied).toBe(true);
    expect(stdout).toContain("isn't about this call");
  });

  test("the next key, pinned beside the first, is taken as it takes over", async () => {
    const next = keyPair();
    const { state, shell } = await pinned([key.publicKey, next.publicKey]);
    state.signs = next;
    expect((await shell("c2", "ls")).denied).toBe(false);
    state.down = true;
    expect((await shell("c3", "ls")).denied).toBe(false);
  });

  test("unsigned, as from an older server: the call goes by it, and an outage then blocks", async () => {
    const hook = connected(ALLOWED, { pins: [key.publicKey] });
    expect((await hook.shell("c1", "ls")).denied).toBe(false);
    hook.state.down = true;
    expect((await hook.shell("c2", "ls")).denied).toBe(true);
  });

  test("a project that pins none asks for no signature and goes on as before", async () => {
    const hook = connected(ALLOWED);
    hook.state.signs = key;
    await hook.shell("c1", "ls");
    expect(hook.last()).not.toHaveProperty("signed");
    hook.state.down = true;
    expect((await hook.shell("c2", "ls")).denied).toBe(false);
  });
});

describe("how long a kept answer stands", () => {
  const at = 1_800_000_000_000;
  const token = signAnswer(
    { ...ABOUT, answer: "clear", at: new Date(at) },
    key,
  );
  const standing = (kept: object, now: object) =>
    standingOf(
      { token, at, up: 50_000, ...kept },
      { pins: [key.publicKey], about: ABOUT, now: { at, up: 50_000, ...now } },
    );

  test.each([
    ["at once", {}, {}, "clear"],
    ["at 30 s", {}, { at: at + 30_000, up: 80_000 }, "clear"],
    ["past 30 s by the clock", {}, { at: at + 30_001 }, "none"],
    [
      "past its end, asked 4 s after it by the file's word",
      { at: at + 4_000 },
      { at: at + 30_001 },
      "none",
    ],
    ["past 30 s by the uptime alone", {}, { up: 80_001 }, "none"],
    ["after a restart", {}, { up: 10 }, "none"],
    ["with the clock before it was asked", {}, { at: at - 1 }, "none"],
    [
      "past its end, all else forged",
      { at: at + 40_000 },
      { at: at + 40_000 },
      "apart",
    ],
    ["5 s behind the server", { at: at - 5_000 }, { at: at - 5_000 }, "clear"],
    [
      "more than 5 s ahead of it",
      { at: at + 5_001 },
      { at: at + 5_001 },
      "apart",
    ],
    ["asked 8 s before it was signed", { at: at - 8_001 }, { at }, "apart"],
  ])("%s", (_label, kept, now, expected) => {
    expect(standing(kept, now)).toBe(expected);
  });
});
