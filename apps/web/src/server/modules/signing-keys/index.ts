import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  signAnswer,
  signingKeyId,
  type AnswerAbout,
  type SignedAnswer,
} from "@nodrail/sdk/protocol";
import type {
  SigningKeyDto,
  SigningKeyListDto,
} from "@/contracts/v1/signing-keys";
import type { DecisionCode } from "@/contracts/v1/activity";
import {
  AppError,
  parseInput,
  parseRows,
  requireCapability,
  type RuntimeContext,
  type WorkspaceContext,
} from "@/server/db/context";
import { describeError } from "@/server/log";
import { recordAudit } from "@/server/modules/audit";
import { newSigningKey, openPrivateKey, signingConfigured } from "./sealed";

/**
 * The key a workspace's access answers are signed with, so that a project
 * that pins it takes no one else's word in an outage. One signs, and one at
 * most waits to take over: its public half is listed first, so projects pin
 * both, and then it is activated and the old one retired at once. A retired
 * key's private half is cleared, and it never signs again.
 *
 * Every change holds the workspace's row, so two never cross, and none
 * lands on a workspace being archived.
 */

const keyRow = z.object({
  id: z.string(),
  public_key: z.string(),
  created_at: z.date(),
  activated_at: z.date().nullable(),
});

const toKey = (row: z.infer<typeof keyRow>): SigningKeyDto => ({
  id: row.id,
  fingerprint: signingKeyId(row.public_key),
  publicKey: row.public_key,
  state: row.activated_at ? "signing" : "next",
  createdAt: row.created_at.toISOString(),
  activatedAt: row.activated_at?.toISOString() ?? null,
});

/** The live keys, the one that signs first. */
async function liveKeys({ manager, workspaceId }: WorkspaceContext) {
  return parseRows(
    keyRow,
    await manager.query(
      `SELECT id, public_key, created_at, activated_at
       FROM nodrail.workspace_signing_keys
       WHERE workspace_id = $1 AND retired_at IS NULL
       ORDER BY activated_at IS NULL`,
      [workspaceId],
    ),
  ).map(toKey);
}

/** Held to the end of the transaction. Doesn't hold up rows that name it. */
async function holdWorkspace({ manager, workspaceId }: WorkspaceContext) {
  const rows: unknown[] = await manager.query(
    `SELECT 1 FROM nodrail.workspaces
     WHERE id = $1 AND archived_at IS NULL FOR NO KEY UPDATE`,
    [workspaceId],
  );
  if (rows.length !== 1) throw new AppError("NOT_FOUND");
}

function requireSigning() {
  if (!signingConfigured())
    throw new AppError(
      "INVALID_INPUT",
      "This control plane signs nothing: whoever runs it must set SIGNING_SECRETS_KEY first.",
    );
}

/** Runs a change of one key, which must be one row: any other undoes it all. */
async function changeOne(
  { manager }: WorkspaceContext,
  sql: string,
  values: unknown[],
  otherwise: () => AppError = () => new AppError("BUSY"),
) {
  const [rows]: [{ public_key: string }[], number] = await manager.query(
    `${sql} RETURNING public_key`,
    values,
  );
  if (rows.length !== 1) throw otherwise();
  return signingKeyId(rows[0]!.public_key);
}

const audit = (
  context: WorkspaceContext,
  [eventType, decisionCode]: [string, DecisionCode],
  subject: string,
  detail?: string,
) =>
  recordAudit(context, {
    eventType,
    decisionCode,
    payload: { subject, ...(detail ? { detail } : {}) },
  });

async function insertKey(context: WorkspaceContext, signs: boolean) {
  const { manager, workspaceId } = context;
  const id = randomUUID();
  const { publicKey, secretSealed } = newSigningKey({ workspaceId, id });
  await manager.query(
    `INSERT INTO nodrail.workspace_signing_keys
       (id, workspace_id, public_key, secret_sealed, activated_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN clock_timestamp() END)`,
    [id, workspaceId, publicKey, secretSealed, signs],
  );
  await audit(
    context,
    signs
      ? ["signing_key.created", "signing_key_created"]
      : ["signing_key.prepared", "signing_key_prepared"],
    signingKeyId(publicKey),
  );
}

/**
 * The keys a project pins. The first is made when first asked for, so any
 * member's plan can show it: it has signed nothing before that.
 */
export async function listSigningKeys(
  context: WorkspaceContext,
): Promise<SigningKeyListDto> {
  requireCapability(context, "workspace:read");
  const configured = signingConfigured();
  let keys = await liveKeys(context);
  if (configured && !keys.length) {
    await holdWorkspace(context);
    // Another may have made it while this one waited.
    if (!(await liveKeys(context)).length) await insertKey(context, true);
    keys = await liveKeys(context);
  }
  return { configured, keys };
}

/** Makes the key that takes over next. It signs nothing until activated. */
export async function prepareSigningKey(
  context: WorkspaceContext,
): Promise<SigningKeyListDto> {
  requireCapability(context, "workspace:settings");
  requireSigning();
  await holdWorkspace(context);
  const keys = await liveKeys(context);
  if (!keys.length) await insertKey(context, true);
  if (keys.some(({ state }) => state === "next"))
    throw new AppError(
      "ALREADY_EXISTS",
      "A next key is already there: activate it, or delete it first.",
    );
  await insertKey(context, false);
  return { configured: true, keys: await liveKeys(context) };
}

const missing = () =>
  new AppError("NOT_FOUND", "This isn't the workspace's next signing key.");

/** The next key signs from now on, and the one before it never again. */
export async function activateSigningKey(
  context: WorkspaceContext,
  key: string,
): Promise<SigningKeyListDto> {
  requireCapability(context, "workspace:settings");
  requireSigning();
  const id = parseInput(z.uuid(), key);
  const { manager, workspaceId } = context;
  await holdWorkspace(context);
  const [next]: { secret_sealed: string }[] = await manager.query(
    `SELECT secret_sealed FROM nodrail.workspace_signing_keys
     WHERE workspace_id = $1 AND id = $2
       AND activated_at IS NULL AND retired_at IS NULL`,
    [workspaceId, id],
  );
  if (!next) throw missing();
  try {
    openPrivateKey(next.secret_sealed, { workspaceId, id });
  } catch {
    throw new AppError(
      "INVALID_INPUT",
      "SIGNING_SECRETS_KEY no longer opens this key, so it can't sign. Delete it and make another.",
    );
  }
  const retired = await changeOne(
    context,
    `UPDATE nodrail.workspace_signing_keys
     SET retired_at = clock_timestamp(), secret_sealed = NULL
     WHERE workspace_id = $1 AND activated_at IS NOT NULL AND retired_at IS NULL`,
    [workspaceId],
  );
  const activated = await changeOne(
    context,
    `UPDATE nodrail.workspace_signing_keys SET activated_at = clock_timestamp()
     WHERE workspace_id = $1 AND id = $2
       AND activated_at IS NULL AND retired_at IS NULL`,
    [workspaceId, id],
  );
  await audit(
    context,
    ["signing_key.activated", "signing_key_activated"],
    activated,
    `in place of ${retired}`,
  );
  return { configured: true, keys: await liveKeys(context) };
}

/** Gives up the next key. The one that signs can only be replaced. */
export async function dropSigningKey(
  context: WorkspaceContext,
  key: string,
): Promise<SigningKeyListDto> {
  requireCapability(context, "workspace:settings");
  const id = parseInput(z.uuid(), key);
  await holdWorkspace(context);
  const dropped = await changeOne(
    context,
    `UPDATE nodrail.workspace_signing_keys
     SET retired_at = clock_timestamp(), secret_sealed = NULL
     WHERE workspace_id = $1 AND id = $2
       AND activated_at IS NULL AND retired_at IS NULL`,
    [context.workspaceId, id],
    missing,
  );
  await audit(context, ["signing_key.dropped", "signing_key_dropped"], dropped);
  return { configured: signingConfigured(), keys: await liveKeys(context) };
}

/** With the workspace archived, which the caller did, holding its row. */
export async function retireSigningKeys({
  manager,
  workspaceId,
}: WorkspaceContext) {
  await manager.query(
    `UPDATE nodrail.workspace_signing_keys
     SET retired_at = clock_timestamp(), secret_sealed = NULL
     WHERE workspace_id = $1 AND retired_at IS NULL`,
    [workspaceId],
  );
}

/** What an answer says; a part its request left out leaves it unsigned. */
type Said = { [Part in keyof AnswerAbout]: AnswerAbout[Part] | undefined } & {
  answer: SignedAnswer["answer"];
};

const whole = (said: Said): said is AnswerAbout & Pick<Said, "answer"> =>
  Object.entries(said).every(
    ([part, value]) => typeof value === "string" || part === "project",
  );

/**
 * The key to sign this answer with, read together with the database's time,
 * which every server of a deployment shares: before the caller looks for a
 * stop, so one made later is never covered by the time signed. Null when
 * nothing can be signed, and the answer then goes unsigned.
 */
export async function openSigningKey({ manager, workspaceId }: RuntimeContext) {
  if (!signingConfigured()) return null;
  const [row]: {
    id: string;
    public_key: string;
    secret_sealed: string;
    at: Date;
  }[] = await manager.query(
    `SELECT id, public_key, secret_sealed, clock_timestamp() AS at
     FROM nodrail.workspace_signing_keys
     WHERE workspace_id = $1 AND activated_at IS NOT NULL AND retired_at IS NULL`,
    [workspaceId],
  );
  if (!row) return null;
  const { id, public_key: publicKey, at } = row;
  try {
    const privateKey = openPrivateKey(row.secret_sealed, { workspaceId, id });
    return {
      sign: (said: Said) =>
        whole(said)
          ? signAnswer({ ...said, at }, { publicKey, privateKey })
          : undefined,
    };
  } catch (error) {
    console.error("A workspace's signing key can't be opened", {
      key: signingKeyId(publicKey),
      error: describeError(error),
    });
    return null;
  }
}
