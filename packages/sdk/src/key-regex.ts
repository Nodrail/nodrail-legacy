// The regular expressions a key may declare (`branch:` sources and
// `pattern`) are read by a small parser over their source, not guessed at:
// a grammar narrow enough that matching stays fast on the hook, which runs
// one on every call, in CI, and on the control plane, which runs them on
// the branch and the value of evidence a CI job sends about a key.
//
// What it takes:
// - a group may be made optional with `?`, and quantified no other way;
// - a quantifier applies to one literal, escape, `.` or class, never to a
//   group or an assertion;
// - no alternation inside a quantified (optional) group;
// - no backreferences and no lookaround;
// - repeats with no bound (`*`, `+`, `{n,}`) of two kinds. One that stops
//   by itself, because what must come next can't be one of its characters
//   (`[A-Z0-9]+-`, or `\d+` at the end), never gives back characters that
//   could help, so it costs one pass: at most MAX_STOPPING of those. Any
//   other can be tried at every length: at most MAX_UNBOUNDED of those;
// - and, as no quantifier nests, the ways to try a match at one place are
//   at most the product of each quantifier's choices (`?` two, `{1,6}` six,
//   an unbounded one that doesn't stop the text's length) and each group's
//   alternatives. A failing match tries every place in the text, and in
//   each way a repeat that stops gives back what it took, so that product,
//   times the text's length, times one plus the text's length for each
//   repeat that stops, is held under MAX_WORK.
//
// The expression is first compiled with the `u` flag, so the parser reads
// only valid syntax; what it doesn't know, it refuses.

/** At most this many repeats with no bound that don't stop by themselves. */
export const MAX_UNBOUNDED = 1;
/** At most this many repeats with no bound that stop by themselves. */
export const MAX_STOPPING = 4;
/** The longest text an expression runs on: a branch, cut to this. */
const MAX_TEXT = 200;
/** At most this many steps for a failing match over the longest text. */
export const MAX_WORK = 200_000;

/** What reading an expression found: its capture groups, or what to change. */
export type KeyRegexShape =
  | {
      ok: true;
      groups: number;
      /** The most steps a failing match over the longest text can take. */
      work: number;
    }
  | { ok: false; problem: string };

class Refused extends Error {}

const QUANTIFIERS = new Set(["*", "+", "?", "{"]);

/** The characters an atom matches: exactly in ASCII, roughly past it. */
type CharSet = { ascii: boolean[]; wide: boolean };

const none = (): CharSet => ({
  ascii: Array.from({ length: 128 }, () => false),
  wide: false,
});
const all = (): CharSet => ({
  ascii: Array.from({ length: 128 }, () => true),
  wide: true,
});
function add(set: CharSet, from: number, to = from) {
  for (let code = from; code <= Math.min(to, 127); code += 1)
    set.ascii[code] = true;
  if (to > 127) set.wide = true;
}
function invert(set: CharSet): CharSet {
  return { ascii: set.ascii.map((member) => !member), wide: true };
}
function union(into: CharSet, set: CharSet) {
  set.ascii.forEach((member, code) => {
    if (member) into.ascii[code] = true;
  });
  into.wide ||= set.wide;
}
const disjoint = (a: CharSet, b: CharSet) =>
  !(a.wide && b.wide) &&
  !a.ascii.some((member, code) => member && b.ascii[code]);
function ranges(...pairs: [string, string][]) {
  const set = none();
  for (const [from, to] of pairs)
    add(set, from.codePointAt(0)!, to.codePointAt(0)!);
  return set;
}
const DIGIT = () => ranges(["0", "9"]);
const WORD = () => ranges(["a", "z"], ["A", "Z"], ["0", "9"], ["_", "_"]);
const SPACE = () => {
  const set = ranges(["\t", "\r"], [" ", " "]);
  set.wide = true;
  return set;
};

function single(code: number) {
  const set = none();
  add(set, code);
  return set;
}

/** `\d`, `\w`, `\s` and their opposites. */
const SHORTHANDS: Record<string, () => CharSet> = {
  d: DIGIT,
  D: () => invert(DIGIT()),
  w: WORD,
  W: () => invert(WORD()),
  s: SPACE,
  S: () => invert(SPACE()),
};
/** `\uHHHH` and `\xHH`: how many hex digits follow. */
const HEX_DIGITS: Record<string, number> = { u: 4, x: 2 };
/** `\t` and the like. */
const CONTROLS: Record<string, number> = {
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  0: 0,
};

type Token =
  | { t: "atom"; set: CharSet; min: number; max: number }
  | { t: "open"; alternatives: number }
  | { t: "close"; optional: boolean }
  | { t: "alt" }
  | { t: "anchor"; end: boolean };

/** One expression's source, read once from the start into tokens. */
class Reader {
  at = 0;
  groups = 0;
  tokens: Token[] = [];
  /** How many `|` have been read so far, in any group. */
  alternations = 0;
  constructor(readonly source: string) {}

  peek(offset = 0) {
    return this.source[this.at + offset];
  }

  /** The whole expression: a disjunction at the top. */
  read() {
    this.disjunction();
    if (this.at < this.source.length) throw new Refused("an unbalanced )");
  }

  /** Alternatives up to a `)` or the end; how many. */
  disjunction() {
    let alternatives = 1;
    while (this.at < this.source.length && this.peek() !== ")") {
      if (this.peek() === "|") {
        alternatives += 1;
        this.alternations += 1;
        this.tokens.push({ t: "alt" });
        this.at += 1;
      } else this.term();
    }
    return alternatives;
  }

  /** An atom and its quantifier, if any. */
  term() {
    const char = this.peek()!;
    if (char === "^" || char === "$") {
      this.at += 1;
      this.tokens.push({ t: "anchor", end: char === "$" });
      return this.refuseQuantifier("an anchor (^ or $)");
    }
    if (char === "(") return this.group();
    let set: CharSet;
    if (char === "\\") {
      const kind = this.peek(1)!;
      if (kind === "b" || kind === "B") {
        this.at += 2;
        this.tokens.push({ t: "anchor", end: false });
        return this.refuseQuantifier(`\\${kind}`);
      }
      set = this.escape(false);
    } else if (char === "[") set = this.characterClass();
    else if (char === ".") {
      this.at += 1;
      set = all();
    } else set = this.literal();
    const [min, max] = this.quantifier();
    this.tokens.push({ t: "atom", set, min, max });
  }

  /** One literal character, a whole code point. */
  literal() {
    const code = this.source.codePointAt(this.at)!;
    this.at += code > 0xffff ? 2 : 1;
    const set = none();
    add(set, code);
    return set;
  }

  /** A group: capturing, named, or non-capturing; optional at most. */
  group() {
    const start = this.at;
    this.at += 1;
    if (this.peek() === "?") {
      const kind = this.peek(1);
      if (kind === ":") this.at += 2;
      else if (kind === "<" && this.peek(2) !== "=" && this.peek(2) !== "!") {
        this.at = this.source.indexOf(">", this.at) + 1;
        this.groups += 1;
      } else
        throw new Refused(
          `${this.source.slice(start, start + 4)}…, a lookaround or a modifier: match the text itself instead`,
        );
    } else this.groups += 1;
    const open: Token = { t: "open", alternatives: 1 };
    this.tokens.push(open);
    const before = this.alternations;
    open.alternatives = this.disjunction();
    this.at += 1; // the `)`
    const optional = this.groupQuantifier();
    this.tokens.push({ t: "close", optional });
    if (optional && this.alternations > before)
      throw new Refused(
        "an optional group with | inside: write each alternative as its own optional group, or move the ? onto single characters",
      );
  }

  /** A group's quantifier: only `?` (or `??`); whether it has one. */
  groupQuantifier() {
    const next = this.peek();
    if (next === "?") {
      this.at += this.peek(1) === "?" ? 2 : 1;
      return true;
    }
    if (next !== undefined && QUANTIFIERS.has(next))
      throw new Refused(
        `a group repeated with ${next === "{" ? "{…}" : next}: only ? may follow a group; repeat a single character, escape or class instead, such as [A-Z0-9]+ for (?:[A-Z]|[0-9])+`,
      );
    return false;
  }

  /** An escape and what it matches; `inClass` reads `\b` as a backspace. */
  escape(inClass: boolean): CharSet {
    const kind = this.peek(1)!;
    if (/[1-9]/.test(kind) || kind === "k")
      throw new Refused(
        `\\${kind}, a backreference: match the text itself instead`,
      );
    if (kind === "p" || kind === "P") {
      this.at = this.source.indexOf("}", this.at) + 1;
      return all();
    }
    if (kind === "u" && this.peek(2) === "{") {
      const close = this.source.indexOf("}", this.at);
      const hex = this.source.slice(this.at + 3, close);
      this.at = close + 1;
      return single(Number.parseInt(hex, 16));
    }
    this.at += 2;
    const shorthand = SHORTHANDS[kind];
    if (shorthand) return shorthand();
    const digits = HEX_DIGITS[kind];
    if (digits !== undefined) {
      this.at += digits;
      return single(
        Number.parseInt(this.source.slice(this.at - digits, this.at), 16),
      );
    }
    if (kind === "c") {
      this.at += 1;
      return all();
    }
    if (kind === "b") return inClass ? single(8) : none();
    return single(CONTROLS[kind] ?? kind.codePointAt(0)!);
  }

  /** A character class, `[...]`, read to its end, and what it matches. */
  characterClass(): CharSet {
    this.at += 1;
    const negated = this.peek() === "^";
    if (negated) this.at += 1;
    const set = none();
    while (this.peek() !== "]") {
      const first = this.classAtom();
      if (this.peek() === "-" && this.peek(1) !== "]" && first.code !== null) {
        this.at += 1;
        const last = this.classAtom();
        if (last.code !== null) add(set, first.code, last.code);
        else union(set, last.set);
      } else union(set, first.set);
    }
    this.at += 1;
    return negated ? invert(set) : set;
  }

  /** One member of a class: a character (with its code) or an escape's set. */
  classAtom(): { set: CharSet; code: number | null } {
    if (this.peek() === "\\") {
      const set = this.escape(true);
      const members = set.ascii.filter(Boolean).length;
      const code = !set.wide && members === 1 ? set.ascii.indexOf(true) : null;
      return { set, code };
    }
    const code = this.source.codePointAt(this.at)!;
    this.at += code > 0xffff ? 2 : 1;
    const set = none();
    add(set, code);
    return { set, code };
  }

  /** A quantifier after a single character, escape or class: its bounds. */
  quantifier(): [number, number] {
    const next = this.peek();
    let bounds: [number, number];
    if (next === "*") bounds = [0, Infinity];
    else if (next === "+") bounds = [1, Infinity];
    else if (next === "?") bounds = [0, 1];
    else if (next === "{") {
      const close = this.source.indexOf("}", this.at);
      const [low = "", high] = this.source.slice(this.at + 1, close).split(",");
      const min = Number(low);
      bounds = [
        min,
        high === undefined ? min : high === "" ? Infinity : Number(high),
      ];
      this.at = close;
    } else return [1, 1];
    this.at += 1;
    if (this.peek() === "?") this.at += 1; // lazy
    return bounds;
  }

  refuseQuantifier(what: string) {
    const next = this.peek();
    if (next !== undefined && QUANTIFIERS.has(next))
      throw new Refused(`${what} repeated: remove the quantifier`);
  }
}

/**
 * Whether the repeat at `index` stops by itself: what must come right after
 * it can't be one of its characters, or nothing must.
 */
function stops(tokens: Token[], index: number) {
  const repeated = tokens[index] as Extract<Token, { t: "atom" }>;
  return blocks(tokens, index + 1, repeated.set);
}

/** Where the group that opens at `open` closes. */
function closing(tokens: Token[], open: number) {
  let depth = 0;
  for (let at = open; at < tokens.length; at += 1) {
    if (tokens[at]!.t === "open") depth += 1;
    else if (tokens[at]!.t === "close" && (depth -= 1) === 0) return at;
  }
  return tokens.length;
}

/**
 * Whether what must match from `from` on can't start with a character of
 * `set`: a required atom disjoint from it, the end, or `$`. An optional
 * group is no boundary: what it starts with and what follows it must both
 * be disjoint, since either can come next.
 */
function blocks(tokens: Token[], from: number, set: CharSet): boolean {
  for (let at = from; at < tokens.length; at += 1) {
    const next = tokens[at]!;
    if (next.t === "close") continue;
    if (next.t === "open") {
      if (next.alternatives > 1) return false;
      const close = closing(tokens, at);
      const skipped = tokens[close];
      if (skipped?.t === "close" && skipped.optional)
        return blocks(tokens, at + 1, set) && blocks(tokens, close + 1, set);
      continue;
    }
    if (next.t === "anchor") return next.end;
    if (next.t === "alt") return false;
    return next.min > 0 && disjoint(next.set, set);
  }
  return true;
}

/**
 * The most steps a failing match over a text of `length` can take, or why
 * the expression is refused (only ever judged at the longest text).
 */
function weigh(tokens: Token[], length = MAX_TEXT) {
  let choices = 1;
  let unbounded = 0;
  let stopping = 0;
  tokens.forEach((token, index) => {
    if (token.t === "open") choices *= token.alternatives;
    else if (token.t === "close" && token.optional) choices *= 2;
    else if (token.t === "atom" && token.max === Infinity) {
      if (stops(tokens, index)) stopping += 1;
      else {
        unbounded += 1;
        choices *= length + 1;
      }
    } else if (token.t === "atom")
      choices *= Math.min(token.max - token.min + 1, length + 1);
    choices = Math.min(choices, Number.MAX_SAFE_INTEGER);
  });
  // The top level's alternatives, which no group token counts.
  choices *=
    tokens.filter(
      (token, index) => token.t === "alt" && depth(tokens, index) === 0,
    ).length + 1;
  if (unbounded > MAX_UNBOUNDED)
    throw new Refused(
      `more than ${MAX_UNBOUNDED} repeat with no bound (*, + or {n,}) that can match what follows it: bound it, such as \\d{1,6} for \\d+, or follow it with a character it can't match, such as [A-Z]+-`,
    );
  if (stopping > MAX_STOPPING)
    throw new Refused(
      `more than ${MAX_STOPPING} repeats with no bound (*, + or {n,}): bound some, such as \\d{1,6} for \\d+`,
    );
  // Each place in the text, each way to try there, and in each way every
  // repeat that stops giving its characters back one by one, in vain.
  const work = choices * (length + 1) * (1 + stopping * length);
  if (length === MAX_TEXT && work > MAX_WORK)
    throw new Refused(
      "too many ways to match it at once, from optional parts (?), ranges ({n,m}), alternatives (|) and repeats together: make some exact, such as \\d{4} for \\d{1,4}, or drop an optional part",
    );
  return work;
}

/** How many groups are open at a token. */
function depth(tokens: Token[], index: number) {
  let open = 0;
  for (let at = 0; at < index; at += 1) {
    if (tokens[at]!.t === "open") open += 1;
    if (tokens[at]!.t === "close") open -= 1;
  }
  return open;
}

/**
 * Whether an expression fits the grammar keys take, and how many capture
 * groups it has; or what to change. Its syntax must already compile with
 * the `u` flag.
 */
export function keyRegexShape(source: string): KeyRegexShape {
  const reader = new Reader(source);
  try {
    reader.read();
    return { ok: true, groups: reader.groups, work: weigh(reader.tokens) };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problem: error.message };
    throw error;
  }
}

/**
 * The most steps a failing match of an expression the grammar takes can
 * take over a text of `length`: how its cost grows with the text.
 */
export function keyRegexWork(source: string, length: number) {
  const reader = new Reader(source);
  reader.read();
  return weigh(reader.tokens, length);
}
