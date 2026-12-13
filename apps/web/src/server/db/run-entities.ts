import { Check, Column, Entity, Index, Unique, type Relation } from "typeorm";
import {
  Clock,
  Fk,
  Id,
  Json,
  OptionalSeq,
  OptionalText,
  OptionalTime,
  OptionalUuid,
  Text,
  Uuid,
  byKeys,
  inWorkspace,
  Keys,
  keysCheck,
  keyPattern,
  member,
  schema,
} from "./columns";
import { Environment, Installation, WorkspaceMembership } from "./entities";

/**
 * One piece of work, named by the integration. A run belongs to the
 * installation that declared it: another installation using the same key has
 * a run of its own, and can never add to or satisfy this one.
 */
@Entity({ schema, name: "runs" })
@Unique(["workspaceId", "environmentId", "installationId", "key"])
@Unique(["workspaceId", "id"])
@Index("runs_recent", ["workspaceId", "environmentId", "lastActivityAt"])
@Index("runs_installation", ["workspaceId", "installationId"])
@Index("runs_key_ref", ["workspaceId", "environmentId", "keyRef"])
@Check("runs_key", `length("key") BETWEEN 1 AND 200`)
@Index("runs_stopped", ["workspaceId", "environmentId"], {
  where: `"stopped_at" IS NOT NULL`,
})
@Check(
  "runs_stop",
  `("stopped_at" IS NULL) = ("stop_reason" IS NULL) AND ("stopped_by" IS NULL OR "stopped_by_guard" IS NULL)`,
)
@Check("runs_stop_reason", `length("stop_reason") BETWEEN 1 AND 500`)
@Check("runs_stopped_by_guard", `"stopped_by_guard" ~ ${keyPattern}`)
@Check("runs_keys", keysCheck)
@Index("runs_by_keys", byKeys)
export class Run {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  @Uuid() installationId!: string;
  @Text() key!: string;
  /**
   * The key's hash as reports name a run (`run_ref`), set by the
   * `runs_key_ref` trigger: what joins sessions, local runs and outcomes.
   */
  @Text({ insert: false, update: false }) keyRef!: string;
  @Clock() createdAt!: Date;
  @Clock() lastActivityAt!: Date;
  /**
   * Set while the run is stopped: every call in it is denied until a person
   * resumes it. By a person (`stopped_by`) or a loop guard on the host
   * (`stopped_by_guard`), never both; the reason is required.
   */
  @OptionalTime() stoppedAt!: Date | null;
  @OptionalUuid() stoppedBy!: string | null;
  @OptionalText() stopReason!: string | null;
  @OptionalText() stoppedByGuard!: string | null;
  /**
   * The place of the latest report of this run the server refused: what it
   * said is missing, so no review begun before it counts (`runEvents`). With
   * when, and the error's code. Set by `markGap` alone.
   */
  @OptionalSeq() unrecordedSeq!: string | null;
  @OptionalTime() unrecordedAt!: Date | null;
  @OptionalText() unrecordedCode!: string | null;
  /** The refused reports' digests, newest first: each marks the run once. */
  @Column({ type: "bigint", array: true, nullable: true })
  unrecordedItems!: string[] | null;
  /** Its shared keys (`{"issue": "ENG-123"}`), each as its hook first sent it. */
  @Keys() keys!: Record<string, string>;
  @Fk(() => Environment, inWorkspace("environment_id"))
  environment!: Relation<Environment>;
  @Fk(() => Installation, inWorkspace("installation_id"))
  installation!: Relation<Installation>;
  @Fk(() => WorkspaceMembership, member("stopped_by"), { nullable: true })
  stopper!: Relation<WorkspaceMembership> | null;
}

/** One agent's work in a run, as its installation reported it. */
@Entity({ schema, name: "run_steps" })
@Unique(["workspaceId", "runId", "stepKey"])
@Index("run_steps_installation", ["workspaceId", "installationId"])
@Index("run_steps_by_finish", ["workspaceId", "finishedAt"])
@Check("run_steps_key", `length("step_key") BETWEEN 1 AND 200`)
@Check("run_steps_agent", `"agent" ~ ${keyPattern}`)
@Check("run_steps_verdict", `"verdict" IS NULL OR "finished_at" IS NOT NULL`)
@Check("run_steps_receipt", `pg_column_size("receipt") <= 16384`)
@Check("run_steps_started", `("started_at" IS NULL) = ("started_seq" IS NULL)`)
@Check(
  "run_steps_finished",
  `("finished_at" IS NULL) = ("finished_seq" IS NULL)`,
)
@Check(
  "run_steps_revision",
  `"revision" IS NULL OR ("revision" ~ '^sha256:[0-9a-f]{64}$' AND "finished_at" IS NOT NULL)`,
)
@Check(
  "run_steps_keys",
  `"keys" IS NULL OR ("finished_at" IS NOT NULL AND ${keysCheck})`,
)
@Check(
  "run_steps_arrived",
  `("arrived_at" IS NULL AND "undated" IS NULL) OR "finished_at" IS NOT NULL`,
)
export class RunStep {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() runId!: string;
  @Text() stepKey!: string;
  @Text() agent!: string;
  @Uuid() installationId!: string;
  @OptionalTime() startedAt!: Date | null;
  @OptionalTime() finishedAt!: Date | null;
  @OptionalSeq() startedSeq!: string | null;
  @OptionalSeq() finishedSeq!: string | null;
  @OptionalText() verdict!: string | null;
  /** Findings and usage, as reported: `{ findings, usage }`. */
  @Json("{}") receipt!: object;
  /**
   * The digest of the agent's definition that finished it (`step.revision`):
   * what step queries group by as `revision`. Null when the hook sent none.
   */
  @OptionalText() revision!: string | null;
  /**
   * The shared keys it counts for (`step.keys`): its run's when it started,
   * written once. Null when the hook sent none: it counts for no key.
   */
  @Column({ type: "jsonb", nullable: true })
  keys!: Record<string, string> | null;
  /** When its finish came: what retention counts from. */
  @OptionalTime() arrivedAt!: Date | null;
  /** True when nobody knows when it finished: it is in no time window. */
  @Column({ type: "boolean", nullable: true }) undated!: boolean | null;
  @Fk(() => Run, inWorkspace("run_id")) run!: Relation<Run>;
  @Fk(() => Installation, inWorkspace("installation_id"))
  installation!: Relation<Installation>;
}
