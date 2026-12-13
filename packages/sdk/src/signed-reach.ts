// What the hook keeps of the control plane's signed answers, and when one
// still lets a call go ahead in an outage. The file is local, so nothing
// beside the answer in it is believed for the server: the signature says
// what was said, about what and when. The other fields can only shorten it.
import { z } from "zod";
import {
  provenAnswer,
  STOP_GRACE_MS,
  type AnswerAbout,
} from "./signed-answer.ts";

/** How far this machine's clock may be from the control plane's. */
export const CLOCK_APART_MS = 5_000;
/** An answer also takes as long as its request may (ACCESS_TIMEOUT_MS). */
const ANSWER_MS = 3_000;

export const keptAnswer = z.object({
  token: z.string(),
  /** When it was asked for: by the clock, and by the machine's uptime. */
  at: z.number(),
  up: z.number(),
});
export type KeptAnswer = z.infer<typeof keptAnswer>;

/** The time, read both ways: setting the clock doesn't move the uptime. */
export type Moment = { at: number; up: number };
export const thisMoment = (now: () => number = Date.now): Moment => ({
  at: now(),
  up: Math.round(Number(process.hrtime.bigint()) / 1e6),
});

const within = (from: number, to: number) =>
  from <= to && to - from <= STOP_GRACE_MS;

/**
 * Whether a kept answer still stands for one: `clear`; `apart`, when the
 * machine's clock and the server's disagree, so its age can't be told; or
 * `none`. Its age is the longest any clock says: since the server looked,
 * since it was asked for, and by the uptime, which a clock set back or a
 * restart doesn't fool.
 */
export function standingOf(
  kept: KeptAnswer | undefined,
  {
    pins,
    about,
    now,
  }: { pins: readonly string[]; about: AnswerAbout; now: Moment },
): "clear" | "apart" | "none" {
  if (!kept) return "none";
  const said = provenAnswer(kept.token, pins, about);
  if ("unproven" in said || said.answer !== "clear") return "none";
  const iat = said.iat * 1000;
  const ahead = iat - kept.at;
  if (ahead < -CLOCK_APART_MS || ahead > CLOCK_APART_MS + ANSWER_MS)
    return "apart";
  const ends = Math.min(said.exp * 1000, iat + STOP_GRACE_MS);
  const fresh =
    within(kept.at, now.at) &&
    within(kept.up, now.up) &&
    iat - CLOCK_APART_MS <= now.at &&
    now.at <= ends;
  return fresh ? "clear" : "none";
}
