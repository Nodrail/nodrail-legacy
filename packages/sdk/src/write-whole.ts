// A file written whole (temporary file, then rename), so a reader never
// sees half of it.
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Writes `text` to `file`. `replace` runs the rename: once, unless the
 * caller checks something before it or tries it again (replace-file.ts).
 */
export function writeWhole(
  file: string,
  text: string,
  replace = (rename: () => void) => rename(),
) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    replace(() => renameSync(temporary, file));
  } finally {
    rmSync(temporary, { force: true });
  }
}
