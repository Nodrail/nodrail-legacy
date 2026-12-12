// A request's answer, read within one time limit and one size. Shared by the
// hook's requests, so its contract is theirs: the limit covers the headers
// and the body together, the body's size is capped, a body given up on
// closes its connection, and whatever goes wrong is thrown, never an empty
// answer. A fetch's own signal isn't enough: once the headers are in, the
// signal can be collected, and a stalled body then never ends.
// Node and browsers.

/** The body ran out of time. */
export class BodyTimeout extends Error {}

/** The body is larger than any answer it could be. */
export class BodyTooLarge extends Error {}

/** The most an answer's body may hold, unless its caller says less: 1 MiB. */
export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * One request's time: `left()` is what its headers may still take, and
 * `json` reads the body in what is left after them.
 */
export function timeLimit(ms: number, maxBytes = MAX_BODY_BYTES) {
  const until = performance.now() + ms;
  // Whole milliseconds: what an abort signal's time-out takes.
  const left = () => Math.max(Math.ceil(until - performance.now()), 0);
  return {
    left,
    json: (response: Response) => jsonWithin(response, left(), maxBytes),
  };
}

/**
 * The response's JSON. Throws BodyTimeout once `ms` have passed,
 * BodyTooLarge past `maxBytes`, and an error for a body that is missing,
 * isn't UTF-8 or isn't JSON.
 */
export async function jsonWithin(
  response: Response,
  ms: number,
  maxBytes = MAX_BODY_BYTES,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("the answer has no body");
  const give = () => void reader.cancel().catch(() => {});
  let late = false;
  const timer = setTimeout(
    () => {
      late = true;
      give();
    },
    Math.max(ms, 0),
  );
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (late) throw new BodyTimeout("the answer's body ran out of time");
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > maxBytes)
        throw new BodyTooLarge(`the answer is larger than ${maxBytes} bytes`);
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    give();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
