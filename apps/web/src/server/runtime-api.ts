import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { MAX_RUNTIME_BODY_BYTES } from "@/contracts/v1/runtime";
import {
  withRuntime,
  type RuntimeContext,
  type RuntimeScope,
} from "@/server/db/context";
import type { RequestTime } from "@/server/db/request-time";
import { answer, bearerToken, readBody, routeOf } from "@/server/http/api";
import type { Asked } from "@/server/log";

/**
 * Every runtime endpoint: authenticate, check scope, run, answer in one shape.
 * Nothing but a body with code "ALLOW" means a tool may run.
 */
export function runtimeRoute<Params = object>(
  scope: RuntimeScope | readonly RuntimeScope[],
  handler: (
    context: RuntimeContext,
    call: {
      body: unknown;
      request: NextRequest;
      params: Params;
      asked: Asked;
    },
  ) => Promise<unknown>,
  {
    mode,
    ends,
    time,
    turn,
  }: {
    mode?: "disconnect";
    /** Whether a request only says what ended, and starts nothing. */
    ends?: (request: NextRequest) => boolean;
    /** What the call waits for before it takes a connection. */
    turn?: (
      request: NextRequest,
      place: { workspaceId: string; environmentId: string; time?: RequestTime },
    ) => Promise<(() => void) | void>;
    /** How long the request may take from now, if its caller waits only so long. */
    time?: (request: NextRequest) => RequestTime | undefined;
  } = {},
) {
  return (
    request: NextRequest,
    segment: { params: Promise<Params> },
  ): Promise<NextResponse> => {
    const route = routeOf(request);
    const run = async (requestId: string) => {
      const within = time?.(request);
      const token = bearerToken(request);
      const body = await readBody(request, MAX_RUNTIME_BODY_BYTES);
      const params = await segment.params;
      return withRuntime(
        token,
        scope,
        (context) =>
          handler(context, {
            body,
            request,
            params,
            asked: { route, requestId },
          }),
        {
          mode,
          ends: ends?.(request),
          time: within,
          admitted: async (place) =>
            turn?.(request, { ...place, time: within }),
        },
      );
    };
    return answer("Host API", run, route);
  };
}
