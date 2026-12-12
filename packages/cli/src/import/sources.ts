import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError } from "../io.ts";

/**
 * Reading what `nodrail import` is pointed at, and nothing beside it. A
 * link is followed only when its real path, the whole chain resolved,
 * stays inside a root being read: the project, the folder import was
 * pointed at, or, with `--follow-links`, an agent file a host's own agents
 * folder links to. A link that leads anywhere else, round in a loop,
 * nowhere, or to anything but a regular file or folder is refused, naming
 * the link and where it leads. Every file is bounded in count and size.
 */

/** Why a file is left out. */
type Reason = "outside" | "big" | "unreadable";

/**
 * A file import leaves out, and why: a link it doesn't follow, a file that
 * isn't a regular file, or one over 1 MB. Met inside a folder being
 * walked, only that file is left out and listed; met at a path named on
 * the command line, or at a file read whole such as `.mcp.json`, it stops
 * the import.
 */
export class Skipped extends CliError {
  constructor(
    readonly full: string,
    private readonly say: (show: (path: string) => string) => string,
    readonly reason: Reason = "unreadable",
    /** For a link that leads out to a regular file: that file's real path. */
    readonly real: string | null = null,
  ) {
    super(say((path) => path));
  }

  /** Why, with each path shown as the person sees it. */
  shown(show: (path: string) => string) {
    return this.say(show);
  }

  /** The same, with what to do about it said after. */
  hinted(hint: string) {
    return new Skipped(
      this.full,
      (show) => `${this.say(show)}. ${hint}`,
      this.reason,
      this.real,
    );
  }
}

/** Calls `read`, handing a skipped file to `skip`, which answers instead. */
export function skipping<T>(
  read: () => T,
  skip: ((skipped: Skipped) => T) | undefined,
): T {
  try {
    return read();
  } catch (error) {
    if (skip && error instanceof Skipped) return skip(error);
    throw error;
  }
}

/**
 * The real paths links may lead into: the project first, then what import
 * was pointed at. `only` names the one folder they are, when it isn't the
 * project.
 */
export type Roots = readonly string[] & { readonly only?: string };

/** Whether a real path is a root or inside one. */
export function within(real: string, roots: Roots) {
  return roots.some((root) => {
    const inside = relative(root, real);
    return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
  });
}

/** A folder's real path, as a root links may lead into. */
export const realRoot = (folder: string) => realpathSync(folder);

export const MAX_FILES = 2000;
export const MAX_BYTES = 1_000_000;

/** A file read from a source, by its full path and as shown to the person. */
export type SourceFile = { full: string; shown: string; content: Buffer };

/** How a path is shown: from the project when inside it, else from home. */
export function showPath(full: string, root: string, home: string) {
  const inProject = relative(root, full);
  if (inProject && !inProject.startsWith("..") && !isAbsolute(inProject))
    return inProject.split(sep).join("/");
  if (inProject === "") return ".";
  const inHome = relative(home, full);
  if (inHome && !inHome.startsWith("..") && !isAbsolute(inHome))
    return `~/${inHome.split(sep).join("/")}`;
  return full;
}

/**
 * A link's target in one form on every system: `/`-separated. Windows
 * keeps and reads back `\\`, which elsewhere is a character of a name.
 */
export const linkForm = (target: string) =>
  sep === "\\" ? target.replaceAll("\\", "/") : target;

/** The target of the link at a path, in that one form. */
export const linkText = (full: string) => linkForm(readlinkSync(full));

/** A link's target as written, shown from the project when absolute. */
const targetOf = (target: string, show: (path: string) => string) =>
  isAbsolute(target) ? show(target) : target;

/** System folders whose files aren't contents: never read. */
const SYSTEM = ["/proc", "/sys", "/dev"];

/** Whether a real path is a regular file with contents to read. */
export function regularFile(real: string) {
  if (sep === "/" && SYSTEM.some((dir) => real.startsWith(`${dir}/`)))
    return false;
  try {
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

/** Whether import reads a folder besides the project: one it was pointed at. */
const pointed = (roots: Roots) =>
  roots.slice(1).some((root) => {
    try {
      return statSync(root).isDirectory();
    } catch {
      return false;
    }
  });

/**
 * Where a link leads, its whole chain resolved, when that stays inside the
 * roots; else why it is skipped.
 */
function followLink(full: string, roots: Roots) {
  const target = linkText(full);
  const link = (which: string) =>
    new Skipped(
      full,
      (show) =>
        `${show(full)} is a link to ${targetOf(target, show)}, which ${which}`,
    );
  let real: string;
  try {
    real = realpathSync(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw link("leads round in a loop");
    if (code === "ENOENT" || code === "ENOTDIR")
      throw link("leads where nothing is. Fix or remove the link");
    throw error;
  }
  if (!within(real, roots))
    throw new Skipped(
      full,
      (show) =>
        `${show(full)} is a link to ${targetOf(target, show)}, which leads outside ${roots.only ?? "the project"}${roots.only ? "; its files are read only from inside it" : pointed(roots) ? " and the folder import was pointed at; nodrail import reads only inside them" : "; nodrail import reads only inside it"}`,
      "outside",
      regularFile(real) ? real : null,
    );
  if (statSync(real).isDirectory()) return "folder" as const;
  if (regularFile(real)) return "file" as const;
  throw link("is neither a regular file nor a folder");
}

/**
 * What is at a path, following a link only into the roots: null when
 * nothing is there. Anything but a regular file or folder is skipped.
 */
export function kindAt(full: string, roots: Roots): "file" | "folder" | null {
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  if (stat.isSymbolicLink()) return followLink(full, roots);
  if (stat.isDirectory()) return "folder";
  if (stat.isFile() && regularFile(full)) return "file";
  throw new Skipped(
    full,
    (show) => `${show(full)} is neither a regular file nor a folder`,
  );
}

/** One file's bytes, bounded, read from where its links lead. */
export function readSource(
  full: string,
  shown: string,
  roots: Roots,
): SourceFile {
  if (kindAt(full, roots) !== "file")
    throw new CliError(`${shown} isn't a file.`);
  // Opened once: what is checked is what is read.
  const handle = openSync(realpathSync(full), "r");
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile())
      throw new Skipped(
        full,
        (show) => `${show(full)} is neither a regular file nor a folder`,
      );
    if (stat.size > MAX_BYTES)
      throw new Skipped(
        full,
        (show) =>
          `${show(full)} is over 1 MB, more than an agent or skill file`,
        "big",
      );
    return { full, shown, content: readFileSync(handle) };
  } finally {
    closeSync(handle);
  }
}

/**
 * Every file under a folder, by path relative to it. A link inside is
 * followed only into the roots, and a folder reached twice is a loop. With
 * `skip`, a link it doesn't follow is handed to it and the walk goes on.
 * Git's own `.git`, a folder or a worktree's file, is never read: `git` is
 * handed each.
 */
export function walk(
  folder: string,
  roots: Roots,
  skip?: (skipped: Skipped) => void,
  git?: (path: string) => void,
): string[] {
  const found: string[] = [];
  const folders = new Set<string>();
  const visit = (relativePath: string) => {
    const full = relativePath ? join(folder, relativePath) : folder;
    const real = realpathSync(full);
    if (folders.has(real))
      throw new Skipped(
        full,
        (show) =>
          `${show(full)} leads back to ${show(real)}, a folder already read: a link loop`,
      );
    folders.add(real);
    for (const entry of readdirSync(full).sort()) {
      const inside = relativePath ? `${relativePath}/${entry}` : entry;
      if (entry.toLowerCase() === ".git") {
        git?.(inside);
        continue;
      }
      skipping(() => {
        const kind = kindAt(join(folder, inside), roots);
        if (kind === "folder") visit(inside);
        else if (kind === "file") found.push(inside);
      }, skip);
      if (found.length > MAX_FILES)
        throw new CliError(
          `${folder} holds over ${MAX_FILES} files. Point nodrail import at a smaller folder.`,
        );
    }
  };
  visit("");
  return found;
}

const GLOB = /[*?[\]{}]/;

/** A glob as a regular expression: `**` any folders, `*` and `?` within one. */
function globPattern(glob: string) {
  let pattern = "";
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at]!;
    if (char === "*" && glob[at + 1] === "*") {
      at++;
      if (glob[at + 1] === "/") {
        at++;
        pattern += "(?:.*/)?";
      } else pattern += ".*";
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else if (/[{}[\]]/.test(char))
      throw new CliError(
        `${glob}: nodrail import takes *, ** and ? in a path, not ${char}.`,
      );
    else pattern += char.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

/**
 * The files a pointed path names: the file itself, every file in a
 * folder, or each file a glob matches under its fixed leading folders.
 * Relative paths are from `cwd`. What it names is a root of its own; a
 * link named itself is followed only into `roots`, and stops the import
 * otherwise. Returns the roots its files may be read from.
 */
export function pointedFiles(
  path: string,
  cwd: string,
  roots: Roots,
  skip?: (skipped: Skipped) => void,
) {
  const parts = path.split(/[/\\]/);
  const first = parts.findIndex((part) => GLOB.test(part));
  if (first < 0) {
    const full = resolve(cwd, path);
    const kind = kindAt(full, roots);
    if (kind === null) throw new CliError(`${path}: nothing is there.`);
    if (kind === "file")
      return { base: resolve(full, ".."), files: [full], roots };
    const inside = [...roots, realpathSync(full)];
    return {
      base: full,
      files: walk(full, inside, skip).map((file) => join(full, file)),
      roots: inside,
    };
  }
  const base = resolve(cwd, parts.slice(0, first).join("/") || ".");
  if (kindAt(base, roots) !== "folder")
    throw new CliError(`${path}: ${base} isn't a folder.`);
  const pattern = globPattern(parts.slice(first).join("/"));
  const inside = [...roots, realpathSync(base)];
  // Only what the glob names is said to be skipped, not all beside it.
  const named = (skipped: Skipped) => {
    if (pattern.test(relative(base, skipped.full).split(sep).join("/")))
      skip?.(skipped);
  };
  return {
    base,
    files: walk(base, inside, skip && named)
      .filter((file) => pattern.test(file))
      .map((file) => join(base, file)),
    roots: inside,
  };
}
