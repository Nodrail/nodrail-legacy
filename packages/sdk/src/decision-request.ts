// A request to the runtime API, as the decision queue's sender makes it:
// what it answered, or why it goes again later.

const SEND_TIMEOUT = 5_000;

/** Where requests go, as whom, and through which fetch. */
export type Api = { base: string; credential: string; send: typeof fetch };

const answered = (status: number) => `The control plane answered ${status}`;

/** A failure worth trying again later: the network, 5xx, 429, 408. */
export class Retry extends Error {}

/** The control plane answered that it failed (a 5xx). */
export class Failed extends Retry {
  readonly status: number;
  constructor(status: number) {
    super(answered(status));
    this.status = status;
  }
}

/**
 * A request to the runtime API: a POST of `body`, or a GET without one.
 * A 5xx is a Retry, unless `retried` leaves it to the caller.
 */
export async function post(
  sender: Api,
  path: string,
  body?: unknown,
  retried = (status: number) => status >= 500,
) {
  let response: Response;
  try {
    response = await sender.send(`${sender.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${sender.credential}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(SEND_TIMEOUT),
      redirect: "error",
    });
  } catch (error) {
    throw new Retry((error as Error).message);
  }
  const json: unknown = await response.json().catch(() => null);
  if (retried(response.status)) throw new Failed(response.status);
  if (response.status === 429 || response.status === 408)
    throw new Retry(answered(response.status));
  const code = (json as { error?: { code?: unknown } } | null)?.error?.code;
  return {
    ok: response.ok,
    status: response.status,
    json,
    code: typeof code === "string" ? code : `HTTP_${response.status}`,
  };
}

/**
 * Whether the control plane works for this credential just now: then what it
 * failed on is at fault, and not an outage. Asked with a heartbeat, which
 * it answers from the same database.
 */
export const works = (api: Api, digest: unknown) =>
  post(api, "/heartbeat", { policy_digest: digest ?? null }).then(
    () => true,
    () => false,
  );
