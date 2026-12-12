// `nodrail status` shows when the saved login expires, from what login and
// whoami recorded: offline, and never a part of the token.
import { readSecretFile, writeSecretFile } from "@nodrail/sdk/command-line";
import { describe, expect, test } from "vitest";
import { DEFAULT_URL } from "../src/api.ts";
import {
  configPath,
  recordExpiry,
  saveToken,
  savedExpiry,
} from "../src/config.ts";
import { fakeApi, TOKEN } from "./support/fake-api.ts";
import { fakeIo } from "./support/fake-io.ts";
import { locked } from "./support/setup-project.ts";

const CLOUD = DEFAULT_URL;
const OTHER = `ndp_ba9876543210_${"B".repeat(43)}`;

/** An applied project; any network use in it fails the test. */
async function applied() {
  const p = await locked();
  expect((await p.run("apply", "--yes")).code).toBe(0);
  return p;
}

const noToken = (text: string) => {
  expect(text).not.toContain("ndp_");
  expect(text).not.toContain("0123456789ab");
  expect(text).not.toContain("AAAA");
};

describe("nodrail status and the saved login", () => {
  test("shows the expiry login recorded, offline", async () => {
    const p = await applied();
    const login = fakeIo({
      fetch: fakeApi().fetch,
      home: p.home,
      stdin: TOKEN,
    });
    expect(await login.run("login", "--token-stdin")).toBe(0);
    const { code, out, err } = await p.run("status");
    expect(code, err).toBe(0);
    expect(out).toContain(
      `Login: your token for ${CLOUD} expires 2027-01-30T00:00:00.000Z.`,
    );
    noToken(out + err);
    const json = await p.run("status", "--json");
    expect(JSON.parse(json.out).login).toEqual({
      url: CLOUD,
      expiry: "known",
      expires_at: "2027-01-30T00:00:00.000Z",
    });
    noToken(json.out + json.err);
  });

  test("a login from before says it isn't recorded and how to see it; whoami then records it", async () => {
    const p = await applied();
    await saveToken(p.home, CLOUD, TOKEN);
    const before = await p.run("status");
    expect(before.code).toBe(0);
    expect(before.out).toContain(
      `Login: when your token for ${CLOUD} expires isn't recorded here; run \`nodrail whoami --url ${CLOUD}\` to see it.`,
    );
    noToken(before.out + before.err);
    const who = fakeIo({ fetch: fakeApi().fetch, home: p.home });
    expect(await who.run("whoami")).toBe(0);
    expect((await p.run("status")).out).toContain(
      "expires 2027-01-30T00:00:00.000Z",
    );
  });

  test("one that never expires is warned about; one past its date says to log in", async () => {
    const p = await applied();
    await saveToken(p.home, CLOUD, TOKEN);
    await recordExpiry(p.home, TOKEN, null);
    const never = await p.run("status");
    expect(never.code).toBe(0);
    expect(never.out).toContain(
      `Login: your token for ${CLOUD} never expires. Create one that does under your account → API tokens, and revoke this one.`,
    );
    await recordExpiry(p.home, TOKEN, "2020-01-01T00:00:00.000Z");
    const past = await p.run("status");
    expect(past.code).toBe(0);
    expect(past.out).toContain(
      `Login: your token for ${CLOUD} expired 2020-01-01T00:00:00.000Z: run \`nodrail login --url ${CLOUD}\`.`,
    );
  });

  test("not logged in says nothing", async () => {
    const p = await applied();
    expect((await p.run("status")).out).not.toContain("Login:");
    expect(JSON.parse((await p.run("status", "--json")).out).login).toBe(null);
  });
});

describe("a recorded expiry is about one token", () => {
  test("a newer token, also one an older nodrail saved, never shows the last one's", async () => {
    const p = await applied();
    await saveToken(p.home, CLOUD, TOKEN);
    await recordExpiry(p.home, TOKEN, "2027-01-30T00:00:00.000Z");
    // An older nodrail changes the token and keeps the fields it doesn't know.
    const file = configPath(p.home);
    const stored = JSON.parse(readSecretFile(file)!) as {
      tokens: Record<string, string>;
    };
    stored.tokens[CLOUD] = OTHER;
    writeSecretFile(file, JSON.stringify(stored));
    expect(await savedExpiry(p.home, OTHER)).toBeUndefined();
    expect((await p.run("status")).out).toContain("isn't recorded here");
    // And the old token's record goes at the next write.
    await saveToken(p.home, CLOUD, OTHER);
    expect(readSecretFile(file)).not.toContain("2027-01-30");
  });

  test.each([
    ["no time", "2030-01-01"],
    ["no offset", "2030-01-01T00:00:00"],
    ["a month that isn't", "2026-13-45T00:00:00Z"],
    ["a day that isn't", "2027-02-30T00:00:00Z"],
    ["another form", "Jan 1 2030 00:00:00 GMT"],
    ["a control character", "2030-01-01T00:00:00Z\u001b[2K"],
    ["a number", 5],
    ["nothing", ""],
  ])("a record with %s is as none", async (_name, at) => {
    const p = await applied();
    await saveToken(p.home, CLOUD, TOKEN);
    await recordExpiry(p.home, TOKEN, at as string);
    const { code, out } = await p.run("status");
    expect(code).toBe(0);
    expect(out).toContain("isn't recorded here");
    expect(out).not.toContain("expires 20");
  });

  test("a date with an offset is one", async () => {
    const p = await applied();
    await saveToken(p.home, CLOUD, TOKEN);
    await recordExpiry(p.home, TOKEN, "2030-01-01T00:00:00.123456+02:00");
    expect(await savedExpiry(p.home, TOKEN)).toBe(
      "2030-01-01T00:00:00.123456+02:00",
    );
  });

  test("a token from NODRAIL_TOKEN is not saved, nor its expiry", async () => {
    const p = await applied();
    const who = fakeIo({
      fetch: fakeApi().fetch,
      home: p.home,
      env: { NODRAIL_TOKEN: TOKEN },
    });
    expect(await who.run("whoami")).toBe(0);
    expect(await savedExpiry(p.home, TOKEN)).toBeUndefined();
    p.env.NODRAIL_TOKEN = TOKEN;
    const { out, err } = await p.run("status");
    expect(out).toContain("isn't recorded here; run `nodrail whoami --url");
    noToken(out + err);
  });
});
