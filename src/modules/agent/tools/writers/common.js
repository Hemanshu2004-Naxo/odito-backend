/**
 * Shared pieces of the agent writers: how a failure from the WordPress / Bridge services becomes a WriterError of the
 * right kind, the "would WordPress change this text?" check, and page -> WordPress post resolution.
 */
import { WriterError } from '../writerContract.js';
import { WordPressConnectionError } from '../../../external_integration/service/wordPressService.js';

/**
 * Maps a failure of a READ-or-WRITE call to the WriterError kind the change service acts on.
 *   conflict  : the Bridge refused because the stored value differs (409 odito_conflict) — nothing written
 *   uncertain : the request may have been sent and its outcome is unknown (timeout, connection dropped, 5xx)
 *   refused   : everything else that is a definite answer (4xx, unsupported field, blocked site URL, bad credentials)
 * Anything that is not a WordPressConnectionError is 'uncertain' (never assume a write did not land).
 */
export function toWriterError(error) {
  if (error instanceof WriterError) return error;
  if (!(error instanceof WordPressConnectionError)) {
    return new WriterError('uncertain', error?.code || 'WRITE_OUTCOME_UNKNOWN', 'The request outcome is unknown.');
  }
  if (error.code === 'CONFLICT') return new WriterError('conflict', 'CONFLICT', error.message, { reason: error.reason || null });
  const uncertainCodes = new Set(['TIMEOUT', 'SITE_UNREACHABLE', 'UNKNOWN_ERROR']);
  if (uncertainCodes.has(error.code) || (error.code === 'WRITE_FAILED' && error.statusCode >= 500)) {
    return new WriterError('uncertain', error.code, error.message);
  }
  return new WriterError('refused', error.code || 'WRITE_REFUSED', error.message);
}

/** Runs a site call and converts any failure with toWriterError. */
export async function siteCall(fn) {
  try {
    return await fn();
  } catch (error) {
    throw toWriterError(error);
  }
}

/**
 * What WordPress's sanitize_text_field() would store for a value, approximated: tags stripped, percent-encoded octets
 * removed, line breaks/tabs and repeated whitespace collapsed, trimmed. The agent only writes values this leaves
 * UNCHANGED, so the value read back after the write equals exactly what was approved.
 */
export function wordPressTextForm(value) {
  return String(value)
    .replace(/<[^>]*>/g, '')
    .replace(/%[a-f0-9]{2}/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Characters as a person counts them (an emoji is one), not UTF-16 code units. */
export const charLength = (value) => Array.from(String(value)).length;

/**
 * Throws VALUE_OUT_OF_BOUNDS / VALUE_NOT_STORABLE_AS_IS unless `value` is a plain string within [min, max] characters
 * that WordPress would store unchanged.
 */
export function assertPlainText(value, { label, min, max }) {
  if (typeof value !== 'string') throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `${label} must be text.`);
  const length = charLength(value);
  if (length < min || length > max) {
    throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `${label} must be ${min}-${max} characters (it is ${length}).`, { min, max, length });
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value) || wordPressTextForm(value) !== value) {
    throw new WriterError('refused', 'VALUE_NOT_STORABLE_AS_IS', `${label} must be plain text without markup, line breaks, repeated spaces, percent-encoding or leading/trailing spaces.`);
  }
}

const POST_TYPES = Object.freeze({ pages: 'page', posts: 'post' });

/**
 * Resolves a page URL on the connected site to its WordPress post. Only posts and pages; the resolver itself refuses
 * URLs that are not on the connected site.
 * @returns {Promise<{type: 'post'|'page', id: number, url: string}>}
 */
export async function resolvePageTarget(resolvePage, connection, pageUrl) {
  if (typeof pageUrl !== 'string' || !/^https?:\/\//i.test(pageUrl)) throw new WriterError('refused', 'INVALID_TARGET', 'A full page URL is required.');
  const resolved = await siteCall(() => resolvePage(connection, pageUrl));
  if (!resolved?.postId) throw new WriterError('refused', 'PAGE_NOT_RESOLVED', 'This URL could not be matched to a WordPress post or page on the connected site.');
  const type = POST_TYPES[resolved.postType];
  if (!type) throw new WriterError('refused', 'UNSUPPORTED_POST_TYPE', 'Only WordPress posts and pages can be changed by the agent.');
  return { type, id: Number(resolved.postId), url: pageUrl };
}

/** The default page resolver: the same one the Task fix flow uses (wordPressUrlResolver via wordPressService). */
export async function defaultResolvePage(connection, pageUrl) {
  const { default: wordPressService } = await import('../../../external_integration/service/wordPressService.js');
  return wordPressService.resolvePostIdFromUrl(connection, pageUrl);
}

export default { toWriterError, siteCall, wordPressTextForm, charLength, assertPlainText, resolvePageTarget, defaultResolvePage };
