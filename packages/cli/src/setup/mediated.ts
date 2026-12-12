// Which connections Nodrail mediates: those whose operations declare an
// `input` or `output` contract, with what each is checked against.
import {
  isRemote,
  usesHostRunConnection,
  type ProjectSetup,
} from "@nodrail/sdk/yaml";
import type { CompiledContracts } from "../contracts/engine.ts";

/**
 * What each connection with a declared `input` or `output` is checked
 * against, as `nodrail connection run` reads it: its bindings and their
 * compiled shapes, pinned by digest, in the file apply writes. Null when no
 * connection declares one, so that file stays as it was.
 */
export function mediatedContracts(
  names: string[],
  contracts: CompiledContracts | null,
): Record<string, ConnectionContracts> | null {
  const found: Record<string, ConnectionContracts> = {};
  for (const name of names) {
    const bindings = (contracts?.bindings ?? []).filter(
      (b) =>
        (b.surface === "S03" || b.surface === "S04") &&
        b.shape !== null &&
        b.name.slice(b.name.indexOf(":") + 1).startsWith(`${name}.`),
    );
    if (bindings.length === 0) continue;
    found[name] = {
      bindings: bindings.map(({ name: binding, surface, shape }) => ({
        name: binding,
        surface,
        shape,
      })),
      shapes: Object.fromEntries(
        bindings.map((b) => [b.shape!, contracts!.shapes[b.shape!]!]),
      ),
    };
  }
  return Object.keys(found).length > 0 ? found : null;
}

/**
 * A remote connection whose calls a contract would have Nodrail mediate:
 * not yet, so plan stops rather than leave a declared check unenforced.
 */
export function remoteMediationProblems(
  connections: ProjectSetup["connections"],
  contracts: CompiledContracts | null,
) {
  return connections
    .filter(
      ({ name, spec }) =>
        isRemote(spec) &&
        !usesHostRunConnection(spec) &&
        mediatedContracts([name], contracts) !== null,
    )
    .map(
      ({ name }) =>
        `connection ${name}: a remote server's calls can't be mediated yet, so its operations can't declare input or output. Remove them, or declare them on a local connection`,
    );
}

/**
 * A connection the host runs itself whose operations declare `input` or
 * `output`: Nodrail isn't between the agent and that server, so it can hold
 * back no result. Refused when the project is read, `policy lock` included,
 * so no lock ever records a check nothing makes.
 */
export function hostRunContractProblems(
  connections: ProjectSetup["connections"],
  contracts: CompiledContracts | null,
) {
  return connections.flatMap(({ name, spec }) =>
    usesHostRunConnection(spec) && mediatedContracts([name], contracts) !== null
      ? [
          {
            ref: `connections.${name}`,
            message:
              "with sign_in: host, the host talks to the server itself, so Nodrail can't check a declared input or output there. Remove them, or declare them on a local connection",
          },
        ]
      : [],
  );
}

/** A connection's slice of the compiled contracts: enough to mediate it. */
export type ConnectionContracts = {
  bindings: { name: string; surface: string; shape: string | null }[];
  shapes: Record<string, CompiledContracts["shapes"][string]>;
};

/** What stops the plan: each part's own, and a remote server's contracts. */
export function planProblems(
  parts: { problems: string[] }[],
  setup: ProjectSetup,
  policy: { contracts: CompiledContracts | null },
) {
  return [
    ...parts.flatMap((each) => each.problems),
    ...remoteMediationProblems(setup.connections, policy.contracts),
  ];
}
