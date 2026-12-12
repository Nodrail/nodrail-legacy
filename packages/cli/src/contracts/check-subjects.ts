// A check's subject and its evidence's agree: a check about the code
// (`work`, `commit`) records evidence about a revision, and a check about
// nothing in the code (`none`) records evidence about the run's key. Any
// other pairing would record results no gate could read.
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { manifestChecks } from "../project/check-result.ts";
import { effectiveDocument, evidenceNeeds } from "../setup/accountable.ts";
import { projectFile } from "../setup/team-files.ts";
import { CliError } from "../io.ts";
import { subjectKey } from "./key-subject.ts";

/** Each mismatch between a check and its evidence's subject, said with the fix. */
export function checkSubjectProblems(manifest: string): string[] {
  let raw: { checks?: unknown; evidence?: Record<string, unknown> } | null;
  try {
    raw = parse(manifest) as typeof raw;
  } catch {
    return [];
  }
  const checks = declaredChecks.safeParse(raw?.checks ?? {});
  if (!checks.success) return [];
  return Object.entries(checks.data).flatMap(([name, check]) => {
    const declared = (raw?.evidence?.[name] as { subject?: unknown } | null)
      ?.subject;
    const subject = typeof declared === "string" ? declared : "none";
    const keyed = subjectKey(subject) !== null;
    if (check.subject === "none" && !keyed)
      return [
        `check ${name} has subject: none, so its evidence ${name} must be about a key (subject: key.<name>), not ${subject}`,
      ];
    if (check.subject !== "none" && keyed)
      return [
        `check ${name} runs on the ${check.subject}, but its evidence ${name} is about ${subject}; give the check subject: none`,
      ];
    return [];
  });
}

/**
 * A `subject: none` check's argument that names something in the project
 * the protect list can't keep: a link or a folder. Its files would stay
 * open to agents, so plan refuses it.
 */
export function unprotectedArgs(root: string, manifest: string): string[] {
  return keyChecks(manifest).flatMap(([name, check]) =>
    [...check.command, ...(check.setup?.command ?? [])].flatMap((arg) => {
      const inside = relative(root, resolve(root, arg));
      if (!inside || inside.startsWith("..") || isAbsolute(inside)) return [];
      try {
        return lstatSync(join(root, inside)).isFile()
          ? []
          : [
              `check ${name} (subject: none) runs ${arg}, which isn't a regular file, so agents can't be kept from changing what it runs; name the script itself`,
            ];
      } catch {
        return [];
      }
    }),
  );
}

/** Refuses a manifest whose checks would record results no gate reads. */
export function refuseCheckSubjects(manifest: string, root?: string) {
  const problems = [
    ...checkSubjectProblems(manifest),
    ...(root ? unprotectedArgs(root, manifest) : []),
  ];
  if (problems.length)
    throw new CliError(`nodrail.yaml: ${problems.join("; ")}.`);
}

/**
 * For the reviewer: a check about a key runs from a copy of the work. The
 * project files its arguments name are on the protect list; a script named
 * only inside a shell string isn't found, so the note says so.
 */
export function keyCheckNotes(manifest: string | null): string[] {
  return keyChecks(manifest).map(
    ([name, check]) =>
      `check ${name} (subject: none) is about the run's key, not the code: it runs \`${check.command.join(" ")}\` from a copy of the work. The project files its arguments name are kept from agents; a file named only inside a shell string is not, so name a script as its own argument or keep it outside the repository.`,
  );
}

/** The `subject: none` checks nodrail.yaml declares, or none when it can't be read. */
function keyChecks(manifest: string | null) {
  return [...manifestChecks(manifest)].filter(
    ([, check]) => check.subject === "none",
  );
}

/**
 * The project files a `subject: none` check runs (its command's and its
 * setup's arguments that name one), for the protect list: its result
 * outlives the run, so an agent must not edit what produces it, run it,
 * and put the file back.
 */
export function keyCheckFiles(root: string): string[] {
  let manifest: string | null = null;
  try {
    manifest = readFileSync(join(root, "nodrail.yaml"), "utf8");
  } catch {
    return [];
  }
  return keyChecks(manifest).flatMap(([, check]) =>
    [...check.command, ...(check.setup?.command ?? [])].flatMap((arg) =>
      projectFile(root, arg),
    ),
  );
}

/**
 * A requirement about a key with no `max_age` accepts a result from any
 * time: an approval given once for an issue opens the gate for good.
 */
export function keyNeedNotes(effective: string | null): string[] {
  return evidenceNeeds(effectiveDocument(effective ?? "")).flatMap(
    ({ gateName, need }) =>
      need.subject !== "revision" && need.max_age === undefined
        ? [
            `Gate "${gateName}" accepts ${need.evidence} for this run's ${need.subject.slice("key.".length)} from any time: add max_age, such as max_age: 1h, if a result should go stale.`,
          ]
        : [],
  );
}
