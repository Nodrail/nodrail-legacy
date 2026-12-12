// Whether each connection a package runner fetches names an exact version.
import type { ConnectionSpec, ProjectSetup } from "@nodrail/sdk/yaml";
import { basename } from "node:path";

/** Programs that fetch the package they run, and how each pins a version. */
const RUNNERS: Record<string, { pinned: RegExp; example: string }> = {
  npx: {
    pinned: /^(?:@[^/@]+\/)?[^@]+@\d+\.\d+\.\d+(?:-[\w.]+)?$/,
    example: "<package>@1.2.3",
  },
  bunx: {
    pinned: /^(?:@[^/@]+\/)?[^@]+@\d+\.\d+\.\d+(?:-[\w.]+)?$/,
    example: "<package>@1.2.3",
  },
  uvx: { pinned: /^[^=]+==\d+(?:\.\d+)*$/, example: "<package>==1.2.3" },
};

/**
 * The package a connection fetches each time it starts, when its command
 * is a package runner: the first argument that isn't a flag. `--from`,
 * `--package` and `-p` name it too.
 */
function fetchedPackage(spec: ConnectionSpec) {
  if (spec.command === undefined) return null;
  const runner = RUNNERS[basename(spec.command)];
  if (!runner) return null;
  const args = spec.args;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (["--from", "--package", "-p"].includes(arg))
      return { runner, name: args[index + 1] ?? "" };
    const joined = /^--(?:from|package)=(.+)$/.exec(arg);
    if (joined) return { runner, name: joined[1]! };
    if (!arg.startsWith("-")) return { runner, name: arg };
  }
  return { runner, name: "" };
}

/**
 * Whether each connection a package runner fetches names an exact version.
 * One that doesn't may run another release at each start, unreviewed: plan
 * says so (`?`), which doesn't stop apply.
 */
export function pinChecks(setup: Pick<ProjectSetup, "connections">) {
  return setup.connections.flatMap(({ name, spec }) => {
    const fetched = fetchedPackage(spec);
    if (!fetched) return [];
    const check = `connection ${name}`;
    return fetched.runner.pinned.test(fetched.name)
      ? [
          {
            name: check,
            ok: true,
            detail: `runs ${fetched.name}, an exact version`,
          },
        ]
      : [
          {
            name: check,
            ok: true,
            unverified: true,
            detail: `runs ${fetched.name || "a package"} with no exact version, so each start may fetch another release. Name one, as ${fetched.runner.example}`,
          },
        ];
  });
}
