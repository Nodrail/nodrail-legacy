import type { EntityManager } from "typeorm";
import { expect, test, vi } from "vitest";
import { AppError } from "@/server/db/context";
import { RequestTime } from "@/server/db/request-time";

const late = () => new AppError("BUSY");
const after = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("the caller is answered when the time is over, whatever the work waits for", async () => {
  const time = new RequestTime(100, late);
  const began = performance.now();
  // As for a connection, which no statement's limit ends.
  let connected = () => {};
  const work = new Promise<void>((resolve) => (connected = resolve)).then(() =>
    time.commit(),
  );
  await expect(time.answer(work)).rejects.toMatchObject({ code: "BUSY" });
  expect(performance.now() - began).toBeLessThan(400);
  connected();
  // It was told no, so nothing it did is kept.
  await expect(work).rejects.toMatchObject({ code: "BUSY" });
});

test("work that is committing by then is answered as it ends", async () => {
  const time = new RequestTime(100, late);
  time.commit();
  await expect(time.answer(after(250).then(() => "counted"))).resolves.toBe(
    "counted",
  );
});

test("a statement that may wait is given what is left, not what there was", async () => {
  const time = new RequestTime(1_000, late);
  const query = vi.fn(async (_sql: string) => []);
  const manager = { query } as unknown as EntityManager;
  expect(time.open()).toBeGreaterThan(900);
  await time.bound(manager);
  // Nothing was waited for yet: no trip to the database for it.
  expect(query).not.toHaveBeenCalled();
  await after(400);
  await time.bound(manager);
  const [, ms] = /^SET LOCAL statement_timeout = '(\d+)ms'$/.exec(
    query.mock.calls[0]![0],
  )!;
  expect(Number(ms)).toBeLessThanOrEqual(600);
  expect(Number(ms)).toBeGreaterThan(0);
  await after(700);
  await expect(time.bound(manager)).rejects.toMatchObject({ code: "BUSY" });
});
