/**
 * One place for "a stored credential could not be decrypted" warnings.
 *
 * Used by the field-level encryption getters in WordPressConnection, GoogleConnection, SocialAccount and
 * PendingMetaConnection. A failed decrypt still returns null (unchanged behaviour), but it is no longer
 * silent: a warning names the model, the field and the document _id so the row can be found and repaired.
 *
 * Never logged: the stored value, any part of the ciphertext, the plaintext, or the key. The reason is
 * the error's code/name only (e.g. "ERR_CRYPTO_INVALID_AUTH_TAG", or "KEY_MISSING" when the env key is absent).
 */
import { LoggerUtil } from './LoggerUtil.js';

/** The _id of the document a getter runs on; for an array subdocument, its owner document's _id. */
export function documentIdOf(ctx) {
  try {
    const owner = typeof ctx?.ownerDocument === 'function' ? ctx.ownerDocument() : null;
    const id = (owner && owner !== ctx ? owner._id : ctx?._id) ?? null;
    return id == null ? null : String(id);
  } catch {
    return null;
  }
}

/** A short, value-free reason for the failure. */
function reasonOf(error) {
  if (error?.code) return String(error.code);
  if (/must be set to a 64-character hex string/.test(error?.message || '')) return 'KEY_MISSING_OR_INVALID';
  return error?.name || 'Error';
}

export function logDecryptFailure({ model, field, documentId = null, error }) {
  LoggerUtil.warn('Stored credential could not be decrypted; returning null', {
    event: 'credential_decrypt_failed',
    model,
    field,
    documentId,
    reason: reasonOf(error),
  });
}

export default { logDecryptFailure, documentIdOf };
