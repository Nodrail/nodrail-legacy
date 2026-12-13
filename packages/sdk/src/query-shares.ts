// What a gate's saved queries read that never leaves the machine. The
// control plane counts a connected project's queries (feature `gate.query`),
// and it only holds keys declared `share: cloud` and receipt fields their
// contract shares. A query that reads anything else could never be met
// there, so such a policy isn't published. Pure.
import { agentName } from "./names.ts";
import {
  hasContracts,
  isAccountable,
  keysOf,
  type PolicyDocument,
} from "./policies.ts";
import type { QueryNeed } from "./query-requirement.ts";
import { isShared, type ResolvedShape } from "./shapes/index.ts";
import { parseMeasure } from "./step-query.ts";

const VALUE = "value.";

/** The paths into a receipt's value the query filters on or sums. */
const valuePaths = ({ read }: QueryNeed) =>
  [
    ...Object.keys(read.where ?? {}),
    ...read.measures.flatMap((text) => {
      const measure = parseMeasure(text);
      return measure && "path" in measure ? [measure.path] : [];
    }),
  ].flatMap((path) =>
    path.startsWith(VALUE) ? [path.slice(VALUE.length)] : [],
  );

/** Whether the value at a path of a receipt leaves the machine. */
function sharesPath(shape: ResolvedShape, path: string) {
  let { properties } = shape;
  for (const [index, name] of path.split(".").entries()) {
    const property = Object.hasOwn(properties, name) ? properties[name] : null;
    if (!property || !isShared(property)) return false;
    if (property.type !== "object") return index === path.split(".").length - 1;
    properties = property.properties;
  }
  return false;
}

/** The fields no receipt the query could read shares, as `value.<path>`. */
function unsharedFields(need: QueryNeed, document: PolicyDocument) {
  const receipts = hasContracts(document) ? document.receipts : {};
  const { agent } = need.read;
  const read =
    agent === undefined
      ? Object.values(receipts)
      : [receipts[agentName(agent)]].filter((each) => each !== undefined);
  // With no declared receipt, a step has no value on the machine either.
  if (!read.length) return [];
  return valuePaths(need)
    .filter((path) => read.every(({ shape }) => !sharesPath(shape, path)))
    .map((path) => `${VALUE}${path}`);
}

/** Why the control plane can't count each gate's queries, in declared words. */
export function unsharedQueryReads(document: PolicyDocument): string[] {
  if (!isAccountable(document)) return [];
  const keys = keysOf(document);
  return document.gates.flatMap((gate) =>
    (gate.queries ?? []).flatMap((need) => {
      const about = `Gate ${gate.name} reads query ${need.query}`;
      const names = [
        ...(need.per === null ? [] : [need.per]),
        ...Object.keys(need.read.keys ?? {}),
      ].filter((name) => keys[name]?.share !== "cloud");
      return [
        ...names.map(
          (name) =>
            `${about} by key ${name}, which stays on each machine, so the control plane can't count it: declare the key share: cloud.`,
        ),
        ...unsharedFields(need, document).map(
          (path) =>
            `${about} by ${path}, which stays on each machine, so the control plane can't count it: declare the field share: cloud.`,
        ),
      ];
    }),
  );
}
