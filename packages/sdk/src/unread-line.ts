// A line the hook can't read in full: which one it is, and what people are told.
import { TooManyPaths } from "./paths.ts";
import type { ActionDescriptor } from "./protocol.ts";

/**
 * The longest line read. macOS and Linux start no command with a longer
 * argument, so a longer line can't be one a shell was given that way.
 */
const MAX_LINE_READ = 1024 * 1024;

export const tooLong = (line: string) => line.length > MAX_LINE_READ;

const WHY =
  "it is too long or names too many files, or a word in it may be a secret";
const DO =
  "Run each command in a call of its own, and keep long text and secrets out of the line.";

/** The refusal of a line that can't be checked. It never repeats the line. */
export const UNREAD_REFUSAL = `Nodrail: this line can't be checked in full: ${WHY}. So it is denied. ${DO}`;

/** Why a shell line too long to read is refused, or null. */
export const longLineRefusal = (
  action: ActionDescriptor,
  input: { command?: unknown },
) =>
  action.tool === "shell" &&
  typeof input.command === "string" &&
  tooLong(input.command)
    ? UNREAD_REFUSAL
    : null;

/** Whether some command of the line is unread (UNREAD in visible-commands.ts). */
export function isUnread({ params }: ActionDescriptor) {
  const shown = params.visible_commands;
  return (
    Array.isArray(shown) &&
    shown.some(
      (each) => typeof each === "object" && each !== null && "unread" in each,
    )
  );
}

/** What a refusal by the rules adds when every deny and gate held on the line. */
export const whyUnread = (action: ActionDescriptor) =>
  isUnread(action)
    ? ` Every deny and gate on commands holds on this line, because it can't be checked in full: ${WHY}. ${DO}`
    : "";

export const tooLongCommand = (input: string | string[]) =>
  typeof input === "string" && tooLong(input);

/** A guard must refuse when its path reader runs out of budget. */
export function refuseUnreadPaths(check: () => string | null) {
  try {
    return check();
  } catch (error) {
    if (error instanceof TooManyPaths) return UNREAD_REFUSAL;
    throw error;
  }
}
