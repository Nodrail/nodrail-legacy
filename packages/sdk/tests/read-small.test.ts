// A small file read whole, or not at all: whatever can't be trusted is null.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { readSmall } from "../src/read-small.ts";

const said = vi.hoisted(() => ({ size: null as number | null }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    fstatSync: (handle: number) => {
      const state = fs.fstatSync(handle);
      if (said.size !== null) state.size = said.size;
      return state;
    },
  };
});
afterEach(() => void (said.size = null));

const place = () => join(mkdtempSync(join(tmpdir(), "nodrail-small-")), "file");
const holding = (text: string) => {
  const file = place();
  writeFileSync(file, text);
  return file;
};

describe("readSmall", () => {
  test("reads a file up to its limit, counted in bytes", () => {
    expect(readSmall(holding("12345"), 5)).toBe("12345");
    expect(readSmall(holding("123456"), 5)).toBeNull();
    expect(readSmall(holding("éé"), 4)).toBe("éé");
    expect(readSmall(holding("éé"), 3)).toBeNull();
  });

  test("an empty file is empty text, not null", () => {
    expect(readSmall(holding(""), 0)).toBe("");
  });

  test.each([
    ["grew", 3],
    ["was cut short", 9],
  ])("one that %s while it was read is null", (_, size) => {
    const file = holding("12345");
    said.size = size;
    expect(readSmall(file, 100)).toBeNull();
  });

  test("a missing file throws", () => {
    expect(() => readSmall(place(), 5)).toThrow("ENOENT");
  });

  test.each([-1, 1.5, Number.NaN, Infinity])("a limit of %s throws", (max) => {
    expect(() => readSmall(holding("1"), max)).toThrow(RangeError);
  });

  // Windows can't open a directory, and has neither pipes nor devices here.
  describe.skipIf(process.platform === "win32")("what isn't a file", () => {
    test("a link to a regular file is followed", () => {
      const link = place();
      symlinkSync(holding("12345"), link);
      expect(readSmall(link, 5)).toBe("12345");
    });

    test("a directory is null", () => {
      const file = place();
      mkdirSync(file);
      expect(readSmall(file, 1e6)).toBeNull();
    });

    test.each(["/dev/zero", "/dev/null"])("a device (%s) is null", (device) => {
      expect(readSmall(device, 1e6)).toBeNull();
    });

    test("a pipe is null, with no wait for a writer", () => {
      const file = place();
      execFileSync("mkfifo", [file]);
      // In a process of its own: a read that waits blocks its thread.
      const read = execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `import { readSmall } from ${JSON.stringify(new URL("../src/read-small.ts", import.meta.url).href)};
console.log(readSmall(${JSON.stringify(file)}, 1e6));`,
        ],
        {
          cwd: join(import.meta.dirname, ".."),
          encoding: "utf8",
          timeout: 8000,
          killSignal: "SIGKILL",
        },
      );
      expect(read.trim()).toBe("null");
    }, 20_000);
  });
});
