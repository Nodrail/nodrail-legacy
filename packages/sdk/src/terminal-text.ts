/** C0 and C1 control characters, and DEL: what a terminal acts on. */
const isControl = (code: number) =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f);

const escapeControls = (text: string, keep: ReadonlySet<string>) =>
  Array.from(text, (character) =>
    isControl(character.charCodeAt(0)) && !keep.has(character)
      ? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
      : character,
  ).join("");

/**
 * Text from the server or a run ledger as plain characters. Agents choose
 * resource, file and branch names and members choose names, so a control character in them could move the cursor
 * or rewrite what a terminal or a prompt shows before someone decides.
 */
export const visible = (text: string) => escapeControls(text, new Set());

/** As `visible`, keeping line breaks and tabs, for text laid out in lines. */
export const visibleLines = (text: string) =>
  escapeControls(text, new Set(["\n", "\t"]));

/** Invisible or direction-changing characters, and the Unicode line breaks. */
const UNSEEN = /[\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * As `visibleLines`, for text a person reads before accepting it, such as
 * what a manifest changes: characters that hide or reorder what is shown
 * (zero-width, right-to-left) are written out too.
 */
export const reviewable = (text: string) =>
  visibleLines(text).replace(UNSEEN, escaped);

/** One line of it: a line break inside a name can't start a line of its own. */
export const reviewableLine = (text: string) =>
  visible(text).replace(UNSEEN, escaped);

/** Text of several lines, each of them one, whatever it names. */
export const reviewableLines = (lines: readonly string[]) =>
  lines.map(reviewableLine).join("\n");

/** An address as `reviewable`, with every letter that isn't ASCII written out. */
export const reviewableAddress = (text: string) =>
  visible(text).replace(/[^\x20-\x7e]/gu, escaped);

function escaped(character: string) {
  const code = character.codePointAt(0)!.toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
}
