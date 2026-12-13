// An answer's body, read within the time its request was given. A fetch's
// own signal covers the wait for the headers; this covers what follows.
// Node and browsers.

/** The body ran out of time. */
export class BodyTimeout extends Error {}

/**
 * The response's JSON, or BodyTimeout once `ms` have passed: the rest of the
 * body is then given up, and its connection with it.
 */
export async function jsonWithin(
  response: Response,
  ms: number,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return JSON.parse("");
  let late = false;
  const timer = setTimeout(
    () => {
      late = true;
      void reader.cancel().catch(() => {});
    },
    Math.max(ms, 0),
  );
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (late) throw new BodyTimeout();
      if (done) return JSON.parse(text + decoder.decode());
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
}
