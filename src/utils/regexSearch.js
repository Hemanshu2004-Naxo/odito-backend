/**
 * Safe "contains" search for user-typed text.
 *
 * User input must never reach `$regex` / `new RegExp` raw: a search like
 * `a+b` or `(` would be read as a pattern (wrong rows, or a thrown
 * "invalid regex" error), and a crafted pattern can backtrack for a very
 * long time. These helpers treat the input as a literal substring and cap
 * its length. Matching stays case-insensitive, so plain text searches behave
 * exactly as before.
 */

/** Longest search text we match on; anything longer is cut to this. */
export const MAX_SEARCH_LENGTH = 200;

/** Escape every regex metacharacter so the string matches itself literally. */
export const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Escaped, length-capped pattern source for `input`, or null when there is
 * nothing to search for (null, undefined or an empty string).
 */
export function literalSearchPattern(input, maxLength = MAX_SEARCH_LENGTH) {
  if (input === undefined || input === null) return null;
  const text = String(input).slice(0, maxLength);
  if (!text) return null;
  return escapeRegex(text);
}

/**
 * Mongo condition `{ $regex, $options: 'i' }` matching `input` as a literal,
 * case-insensitive substring, or null when there is nothing to search for.
 */
export function literalSearchCondition(input, maxLength = MAX_SEARCH_LENGTH) {
  const pattern = literalSearchPattern(input, maxLength);
  return pattern === null ? null : { $regex: pattern, $options: 'i' };
}

/** JS RegExp equivalent of literalSearchCondition (case-insensitive), or null. */
export function literalSearchRegExp(input, maxLength = MAX_SEARCH_LENGTH) {
  const pattern = literalSearchPattern(input, maxLength);
  return pattern === null ? null : new RegExp(pattern, 'i');
}

export default { MAX_SEARCH_LENGTH, escapeRegex, literalSearchPattern, literalSearchCondition, literalSearchRegExp };
