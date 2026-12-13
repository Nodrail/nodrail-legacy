const held = (value: unknown): unknown =>
  typeof value === "string"
    ? value.replaceAll("\0", "\u2400").replace(/\p{Surrogate}/gu, "\ufffd")
    : Array.isArray(value)
      ? value.map(held)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, each]) => [held(key), held(each)]),
          )
        : value;

/**
 * An item with its text as the control plane's database can hold it: a NUL
 * as its visible symbol, and half of a character pair replaced, in names and
 * values. An agent writes these, and no call or step must go unrecorded for
 * one.
 */
export const storable = <T>(item: T) => held(item) as T;
