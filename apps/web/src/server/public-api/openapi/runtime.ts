import { z } from "zod";
import { submitContractEventInput } from "@/contracts/v1/contract-events";
import { evidenceStatusQuery } from "@/contracts/v1/evidence";
import { queryStatusQuery } from "@/contracts/v1/gate-query";
import {
  reserveSharedInput,
  settleSharedInput,
  startSharedInput,
} from "@/contracts/v1/runtime-budgets";
import {
  hostDecisionsInput,
  hostDecisionsResult,
} from "@/contracts/v1/runtime-decisions";
import {
  heartbeatInput,
  idempotencyKey,
  runKeys,
  permitInput,
  policyDigest,
  reportInput,
  runtimeAgent,
  stepInput,
  submitActionInput,
} from "@/contracts/v1/runtime";
import { hostObservationInput } from "@/contracts/v1/runtime-inventory";
import {
  callsEnded,
  fullRunLimit,
  heartbeatEvents,
  runKeyText,
  sessionRef,
  subagentRef,
} from "@/contracts/v1/coordination";
import type { RuntimeScope } from "@/server/db/context";
import { operation, type Operation } from "./operation";

const runtime = (
  method: Operation["method"],
  path: string,
  summary: string,
  {
    scope,
    ...schemas
  }: Omit<Parameters<typeof operation>[3], "auth"> & {
    scope: RuntimeScope;
  },
) =>
  operation(method, `/runtime${path}`, summary, {
    auth: { runtime: scope },
    ...schemas,
  });

export const runtimeOperations = [
  runtime("get", "/actions", "Find an action by its idempotency key", {
    scope: "actions:read-own",
    query: z.object({ idempotency_key: idempotencyKey }),
  }),
  runtime("post", "/actions", "Submit a host action", {
    scope: "actions:submit",
    headers: { "Idempotency-Key": idempotencyKey },
    body: submitActionInput,
  }),
  runtime("get", "/actions/{id}", "Read the status of a host action", {
    scope: "actions:read-own",
  }),
  runtime(
    "post",
    "/actions/{id}/permit",
    "Request a permit for a host action",
    { scope: "permits:request", body: permitInput },
  ),
  runtime(
    "post",
    "/actions/{id}/reports",
    "Report the outcome of a host action",
    { scope: "reports:write-own", body: reportInput },
  ),
  runtime("post", "/budgets/reserve", "Reserve shared budget capacity", {
    scope: "budgets:reserve",
    body: reserveSharedInput,
  }),
  runtime(
    "post",
    "/budgets/start",
    "Claim a shared budget lease for execution",
    {
      scope: "budgets:reserve",
      body: startSharedInput,
    },
  ),
  runtime(
    "post",
    "/budgets/settle",
    "Report the outcome of a shared budget lease",
    {
      scope: "reports:write-own",
      body: settleSharedInput,
    },
  ),
  runtime("post", "/contract-events", "Submit a contract event", {
    scope: "actions:submit",
    body: submitContractEventInput,
  }),
  runtime(
    "post",
    "/decisions",
    "Record a batch of decisions made on the host",
    {
      scope: "decisions:write",
      body: hostDecisionsInput,
      result: hostDecisionsResult,
    },
  ),
  runtime(
    "get",
    "/evidence/status",
    "Check an evidence requirement for the host's environment",
    {
      scope: "evidence:read",
      query: evidenceStatusQuery.omit({ environment: true }),
    },
  ),
  runtime(
    "get",
    "/queries/status",
    "Count the steps a gate's requirement on a saved query reads, in the host's project",
    { scope: "policy:read", query: queryStatusQuery },
  ),
  runtime("post", "/heartbeat", "Record an installation heartbeat", {
    scope: "heartbeat:write",
    body: heartbeatInput,
  }),
  runtime(
    "get",
    "/access",
    "Check fresh access for a host-asserted caller. A machine pause blocks every caller.",
    {
      scope: "policy:read",
      query: z.object({
        agent: runtimeAgent,
        call: idempotencyKey
          .optional()
          .describe("The key that will be used to report this decision"),
        policy_digest: policyDigest
          .optional()
          .describe("Required for enrolled hosts"),
        workspace_revision: policyDigest
          .optional()
          .describe("Required for enrolled hosts"),
        run: runKeyText
          .optional()
          .describe(
            "The call's run key, as the hook's ledger names it; the answer then says whether the run is stopped, and with session the session's usage joins the run. Required with session when the policy has run limits",
          ),
        session: sessionRef
          .optional()
          .describe("The host session's hash: sha256(session id)[0:32]"),
        event: z
          .enum(heartbeatEvents)
          .optional()
          .describe("The hook event this check is a heartbeat for"),
        keys: runKeys
          .optional()
          .describe(
            "The run's keys declared share: cloud, each as key.<name>=<value> (key.issue=ENG-123); run limits per: key.<name> count per value",
          ),
        dispatch: z
          .literal("1")
          .optional()
          .describe(
            "The call starts a subagent: run limits that count dispatches count it until its outcome, its session's Stop or SessionEnd, or its lease runs out",
          ),
        brief: z
          .string()
          .optional()
          .describe(
            "With dispatch: each brief field a run limit counts by, as brief.<path>=<sha256 hex of the value> (brief.customer_ref=<64 hex>). Only a field the team already reports (report: true) can be one; it is sent as a digest, not the value, but a short value's digest can be guessed",
          ),
        resume: z
          .literal("1")
          .optional()
          .describe(
            "With event SessionStart: the session resumed in a new process, so what it dispatched before is over",
          ),
        calls: z
          .string()
          .optional()
          .describe(
            "The ids of the run limits with count: calls that this call matches, comma-separated; empty when it matches none. Required on a PreToolUse when the policy has such limits. The command itself is never sent",
          ),
        subagent: subagentRef
          .optional()
          .describe(
            "The subagent the event is of, as sha256(the host's id for it)[0:32]",
          ),
        ended: callsEnded
          .optional()
          .describe(
            "What the event ends of the calls its session holds places for: this call, the main agent's turn, the subagent, or the session",
          ),
      }),
      result: z.object({
        paused: z.boolean(),
        agent: z.string(),
        admission_id: z.string().optional(),
        project_id: z.uuid().nullable(),
        workspace: z.string(),
        environment: z.string(),
        paused_agents: z.array(z.string()).optional(),
        reason: z.string().optional(),
        run_stopped: z
          .object({
            at: z.string(),
            reason: z.string(),
            by: z.enum(["person", "guard"]),
            guard: z.string().optional(),
          })
          .nullable()
          .optional()
          .describe("With `run`: the run's stop, or null while it runs"),
        run_limit: fullRunLimit
          .nullable()
          .optional()
          .describe(
            "With run and session: the run limit that is full, or null",
          ),
        run_limit_warning: fullRunLimit
          .optional()
          .describe(
            "With run and session: a full run limit with mode: warn; the call goes ahead",
          ),
        calls_counted: z
          .array(z.string())
          .optional()
          .describe(
            "With calls, when no run limit refuses: the limits named there that were decided. One missing wasn't counted",
          ),
      }),
    },
  ),
  runtime("post", "/inventory", "Record an enrolled host observation", {
    scope: "heartbeat:write",
    body: hostObservationInput,
  }),
  runtime(
    "post",
    "/disconnect",
    "Revoke the calling machine enrollment credential",
    {
      scope: "policy:read",
      body: z.object({}),
      result: z.object({ revoked: z.boolean() }),
    },
  ),
  runtime("get", "/identity", "Read the calling installation's identity", {
    scope: "actions:read-own",
  }),
  runtime("get", "/policy", "Read the policy for the host's environment", {
    scope: "policy:read",
  }),
  runtime(
    "get",
    "/capabilities",
    "Read the request features this server reads beyond the 0.12.0-era ones",
    {
      scope: "actions:submit",
      result: z.object({
        features: z
          .array(z.string())
          .describe(
            "Each names the field it adds to a request: run.keys, receipt.checked, decision.recorded, run.lifecycle. A hook leaves out what isn't listed; a server without this route reads none",
          ),
      }),
    },
  ),
  runtime("post", "/steps", "Record a run step", {
    scope: "actions:submit",
    body: stepInput,
  }),
  runtime(
    "get",
    "/receipt-contract",
    "Read the receipt contract the live policy reads an agent's receipts with",
    {
      scope: "actions:submit",
      errors: {
        "404":
          "NOT_FOUND: an enrolled installation's policy is pinned by its digest, which this read doesn't name; its hook reads .nodrail/contracts.json, which nodrail apply writes",
        "422": "INVALID_INPUT: agent is missing or isn't an agent name",
      },
      query: z.object({ agent: runtimeAgent.unwrap() }),
      result: z.object({
        contract: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe(
            "What a hook reads a receipt with: name, format, header, contract (the digest Cloud pins) and shape; null when the agent has none",
          ),
      }),
    },
  ),
];
