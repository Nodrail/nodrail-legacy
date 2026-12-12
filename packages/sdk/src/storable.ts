/**
 * Text as the control plane's database can hold it: a NUL as its visible
 * symbol, and half of a character pair replaced. An agent writes these, and
 * a call must not go unrecorded for one.
 */
export const storable = (value: unknown): unknown =>
  typeof value === "string"
    ? value.replaceAll("\0", "\u2400").replace(/\p{Surrogate}/gu, "\ufffd")
    : Array.isArray(value)
      ? value.map(storable)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, each]) => [
              storable(key),
              storable(each),
            ]),
          )
        : value;
