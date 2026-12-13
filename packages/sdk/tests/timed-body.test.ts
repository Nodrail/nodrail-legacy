// The body reader requests share: one time limit, a size cap, the
// connection given up on any failure, and a failure is always an error.
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { BodyTimeout, BodyTooLarge, jsonWithin } from "../src/timed-body.ts";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A server's answer, and whether its connection was closed on it. */
async function answer(write: (response: ServerResponse) => void) {
  let closed = () => {};
  const gone = new Promise<true>((resolve) => (closed = () => resolve(true)));
  const server = createServer((_request, response) => {
    response.on("close", () => closed());
    write(response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { response: await fetch(`http://127.0.0.1:${port}`), gone };
}

/** Writes for as long as the connection takes it. */
function endlessly(response: ServerResponse) {
  const chunk = Buffer.alloc(64 * 1024, " ");
  const more = () => {
    while (!response.destroyed && response.write(chunk));
    response.once("drain", more);
  };
  more();
}

describe("a body read within its time", () => {
  test("is its JSON", async () => {
    const { response } = await answer((to) => to.end('{"a":"é"}'));
    expect(await jsonWithin(response, 5_000)).toEqual({ a: "é" });
  });

  test("that never ends is given up at the size cap, and its connection closed", async () => {
    const { response, gone } = await answer(endlessly);
    await expect(jsonWithin(response, 20_000, 1024)).rejects.toThrow(
      BodyTooLarge,
    );
    expect(await gone).toBe(true);
  });

  test("that stalls is given up in time, and its connection closed", async () => {
    const { response, gone } = await answer((to) => to.write('{"a":'));
    await expect(jsonWithin(response, 50)).rejects.toThrow(BodyTimeout);
    expect(await gone).toBe(true);
  });

  test("with no time left isn't read", async () => {
    const { response } = await answer((to) => to.write('{"a":1}'));
    await expect(jsonWithin(response, 0)).rejects.toThrow(BodyTimeout);
  });

  test("that can't be decoded or parsed, or isn't there, is an error", async () => {
    const broken = async (body: string | Buffer) =>
      jsonWithin((await answer((to) => to.end(body))).response, 5_000);
    await expect(broken("")).rejects.toThrow();
    await expect(broken("<html>")).rejects.toThrow();
    await expect(broken(Buffer.from([0x22, 0xff, 0x22]))).rejects.toThrow();
    await expect(
      jsonWithin(new Response(null, { status: 204 }), 5_000),
    ).rejects.toThrow("no body");
  });
});
