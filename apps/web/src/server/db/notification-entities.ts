import {
  Check,
  Column,
  Entity,
  Index,
  Unique,
  type Relation,
} from "typeorm";
import {
  Clock,
  Fk,
  Id,
  Int,
  Json,
  OptionalText,
  OptionalTime,
  Text,
  Uuid,
  inWorkspace,
  member,
  schema,
} from "./columns";
import { Workspace, WorkspaceMembership } from "./entities";

/**
 * Notifications waiting to go out, in their own module: nothing else in the
 * schema references them. Every export here is a table (see options.ts).
 */

const notificationKinds =
  "'integration_stale', 'usage_alert', 'job.attempt.finished', 'gate.held', 'budget.reached', 'run.stopped', 'webhook.test'";

/**
 * A webhook an admin configured (J4): a name `notifications.<n>.to.webhook`
 * names, an https URL and the secret its deliveries are signed with, kept
 * encrypted (`v2:<key id>:` AES-256-GCM under WEBHOOK_SECRETS_KEY) and readable by
 * the delivery role only. Deleting one keeps the row, without its secret,
 * so its deliveries still name it; its name is free again.
 */
@Entity({ schema, name: "webhook_endpoints" })
@Unique(["workspaceId", "id"])
@Index("webhook_endpoints_active_name", ["workspaceId", "name"], {
  unique: true,
  where: `"deleted_at" IS NULL`,
})
@Check("webhook_endpoints_name", `"name" ~ '^[a-z][a-z0-9-]{0,62}$'`)
@Check(
  "webhook_endpoints_url",
  `length("url") BETWEEN 8 AND 2000 AND "url" ~ '^https?://'`,
)
@Check(
  "webhook_endpoints_secret",
  `("deleted_at" IS NULL) = ("secret_sealed" IS NOT NULL) AND ("secret_sealed" IS NULL OR "secret_sealed" ~ '^v2:[0-9a-f]{8}:[A-Za-z0-9_-]+$')`,
)
@Check("webhook_endpoints_hint", `"secret_hint" ~ '^[A-Za-z0-9_-]{4}$'`)
export class WebhookEndpoint {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Text() name!: string;
  @Text() url!: string;
  /** The signing secret, sealed; null once deleted. */
  @Column({ type: "text", nullable: true }) secretSealed!: string | null;
  /** The secret's last four characters, so a person can tell which they hold. */
  @Text() secretHint!: string;
  @Uuid() createdBy!: string;
  @Clock() createdAt!: Date;
  @OptionalTime() deletedAt!: Date | null;
  @Fk(() => Workspace, { workspace_id: "id" })
  workspace!: Relation<Workspace>;
}

/** Written with its event. Delivery can fail or repeat and grants nothing. */
@Entity({ schema, name: "notification_outbox" })
@Unique(["workspaceId", "dedupeKey"])
@Index("notification_outbox_due", ["state", "availableAt"])
@Index("notification_outbox_by_endpoint", [
  "workspaceId",
  "endpointId",
  "createdAt",
])
@Check("notification_kind", `"kind" IN (${notificationKinds})`)
@Check(
  "notification_state",
  `"state" IN ('pending', 'sending', 'delivered', 'failed', 'dropped')`,
)
@Check(
  "notification_channel",
  `("channel" = 'email' AND "recipient_user_id" IS NOT NULL AND "recipient_email" IS NOT NULL AND "endpoint_id" IS NULL) OR ("channel" = 'webhook' AND "endpoint_id" IS NOT NULL AND "recipient_user_id" IS NULL AND "recipient_email" IS NULL)`,
)
@Check("notification_attempts", `"attempts" >= 0`)
@Check("notification_payload", `pg_column_size("payload_safe") <= 4096`)
export class NotificationOutbox {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Text() kind!: string;
  @Text({ default: "email" }) channel!: string;
  /** An email's recipient; null for a webhook delivery. */
  @Column({ type: "uuid", nullable: true }) recipientUserId!: string | null;
  @Column({ type: "text", nullable: true }) recipientEmail!: string | null;
  /** A webhook delivery's endpoint; null for an email. */
  @Column({ type: "uuid", nullable: true }) endpointId!: string | null;
  @Json("{}") payloadSafe!: object;
  @Text() dedupeKey!: string;
  @Text({ default: "pending" }) state!: string;
  @Int({ default: 0 }) attempts!: number;
  @Clock() availableAt!: Date;
  @OptionalTime() leaseUntil!: Date | null;
  @OptionalTime() deliveredAt!: Date | null;
  @OptionalText() lastError!: string | null;
  @Clock() createdAt!: Date;
  @Fk(() => WorkspaceMembership, member("recipient_user_id"), {
    nullable: true,
  })
  recipient!: Relation<WorkspaceMembership> | null;
  @Fk(() => WebhookEndpoint, inWorkspace("endpoint_id"), { nullable: true })
  endpoint!: Relation<WebhookEndpoint> | null;
}
