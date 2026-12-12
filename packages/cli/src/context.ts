import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { NodrailApi } from "./api.ts";
import { reviewable } from "@nodrail/sdk/ledger";
import {
  heldBackToken,
  resolveToken,
  resolveUrl,
  savedOrigin,
} from "./config.ts";
import { CliError, type Io } from "./io.ts";

export type Values = {
  json?: boolean;
  environment?: string;
  workspace?: string;
  url?: string;
  yes?: boolean;
  agent?: string;
  runtime?: string;
  "require-active"?: boolean;
  "replace-live"?: boolean;
  check?: boolean;
  details?: boolean;
  detach?: boolean;
  names?: boolean;
  q?: string;
  outcome?: string;
  job?: string;
  "job-outcome"?: string;
  kind?: string;
  range?: string;
  run?: string;
  key?: string[];
  limit?: string;
  cursor?: string;
  days?: string;
  since?: string;
  "group-by"?: string;
  measure?: string[];
  where?: string[];
  list?: string;
  source?: string;
  "token-stdin"?: boolean;
  "confirm-ended"?: boolean;
  machine?: boolean;
  reason?: string;
  "usage-telemetry"?: boolean;
  "no-usage-telemetry"?: boolean;
  agents?: string[];
  skills?: string[];
  mcp?: string[];
  plugin?: string[];
  into?: string;
  user?: boolean;
  local?: boolean;
  watch?: boolean;
  prefer?: string;
  "dry-run"?: boolean;
  force?: boolean;
  strict?: boolean;
  copy?: boolean;
  "follow-links"?: boolean;
  "allow-skill"?: string[];
  all?: boolean;
  cases?: string;
  event?: string;
  "github-event"?: string;
};

/** What one command gets: its arguments, the terminal and the API. */
export type Command = {
  io: Io;
  values: Values;
  args: string[];
  url: string;
  api(root?: string): Promise<NodrailApi>;
  /** The Nodrail a project folder uses, and the token for it, if any. */
  login(root?: string): Promise<{
    url: string;
    workspace: string | undefined;
    token: string | null;
  }>;
  /** Machine output on stdout, or the person's text. */
  print(value: unknown, text: () => string): void;
  /** Notes for the person; on stderr with --json so stdout stays parseable. */
  say(text: string): void;
};

export async function commandFor(
  io: Io,
  values: Values,
  args: string[],
  name: string,
): Promise<Command> {
  const origin = name === "login" ? undefined : await savedOrigin(io.home);
  const project = ["login", "logout"].includes(name)
    ? null
    : connectionAt(io.cwd);
  const urlFor = (connection: typeof project) =>
    connection && !values.url && !io.env.NODRAIL_URL
      ? resolveUrl({}, connection.url)
      : resolveUrl(io.env, values.url, origin);
  const url = urlFor(project);
  const at = (root: string) => (root === io.cwd ? project : connectionAt(root));
  const login = async (root = io.cwd) => {
    const connection = at(root);
    const destination = urlFor(connection);
    const workspace = values.workspace ?? connection?.workspace;
    const token = await resolveToken(io.env, io.home, destination, workspace);
    return { url: destination, workspace, token };
  };
  return {
    io,
    values,
    args,
    url,
    async api(root = io.cwd) {
      const connection = at(root);
      const { url: destination, workspace, token } = await login(root);
      if (!token)
        throw new CliError(
          `Not logged in to ${destination}. Run \`nodrail login --url ${destination}\`, or set NODRAIL_TOKEN.${heldBackToken(io.env, destination)}`,
        );
      return new NodrailApi({
        token,
        url: destination,
        workspace,
        environment: values.environment ?? connection?.environment,
        fetch: io.fetch,
      });
    },
    login,
    print(value, text) {
      // JSON escapes control characters itself; text is written out once more:
      // what a plan says is what a person accepts.
      io.out(values.json ? JSON.stringify(value, null, 2) : reviewable(text()));
    },
    say(text) {
      if (values.json) io.err(reviewable(text));
      else io.out(reviewable(text));
    },
  };
}

/** Project coordinates are explicit; a bare command outside a project uses the last login. */
function connectionAt(root: string) {
  try {
    const connect = parse(readFileSync(join(root, "nodrail.yaml"), "utf8"))
      ?.connect as
      | {
          decide?: string;
          url?: string;
          workspace?: string;
          environment?: string;
        }
      | undefined;
    return connect?.decide === "cloud" ? connect : null;
  } catch {
    return null;
  }
}
