/** Strip a suffix in one backwards pass; unanchored `class+$` can rescan every prefix. */
export function stripTrailingCharacters(value: string, characters: string): string {
  let end = value.length;
  while (end > 0 && characters.includes(value[end - 1] as string)) end -= 1;
  return value.slice(0, end);
}

/** A UTF-16 surrogate with no partner: a half of an astral character. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * The string with every lone surrogate replaced by U+FFFD, which is what
 * Postgres stores for one (the driver encodes UTF-8, and a lone surrogate has
 * no UTF-8). A key written to the database must be well-formed here first, or
 * JavaScript and Postgres hold two different strings for one stored key.
 * The ES2022 library this package targets does not declare
 * `String.prototype.toWellFormed`.
 */
export function wellFormed(value: string): string {
  return value.replace(LONE_SURROGATE, '\ufffd');
}

/**
 * A run of combining marks longer than any script writes. The two half-width
 * katakana voicing signs are letters that decompose to marks.
 */
const LONG_MARK_RUN = /([\p{M}\uff9e\uff9f]{256})[\p{M}\uff9e\uff9f]+/gu;

/**
 * The text with each run of combining marks cut to its first 256. Unicode
 * normalisation sorts a run of marks in time that grows with the square of its
 * length, so call this before it on text of any length.
 */
export function boundMarkRuns(value: string): string {
  return value.replace(LONG_MARK_RUN, '$1');
}
