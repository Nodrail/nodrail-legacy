import { unansweredInput, unansweredStored } from "@/contracts/v1/unanswered";
import { operation } from "./operation";

export const runUnansweredOperations = [
  operation(
    "post",
    "/runtime/runs/unanswered",
    "Record calls that went ahead while this server couldn't answer (run.unanswered)",
    {
      auth: { runtime: "actions:submit" },
      body: unansweredInput,
      result: unansweredStored,
    },
  ),
];
