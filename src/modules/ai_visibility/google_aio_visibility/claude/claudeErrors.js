import { GOOGLE_AIO_ERROR, classifyProviderError } from '../provider/providerErrors.js';

/**
 * Claude request errors. DataForSEO's status codes mean the same thing for every endpoint, so the Google AI Overview classification
 * (retryable / fatal / per-question) is reused as is; only the CODE is renamed so a stored error says CLAUDE_*, never GOOGLE_AIO_*.
 */

export const CLAUDE_ERROR = Object.freeze(Object.fromEntries(Object.entries(GOOGLE_AIO_ERROR).map(([k, v]) => [k, v.replace(/^GOOGLE_AIO_/, 'CLAUDE_')])));

/** Any thrown error -> a classified provider error whose code starts with CLAUDE_. Never throws. */
export function toClaudeError(raw) {
  const error = classifyProviderError(raw);
  if (typeof error.code === 'string' && error.code.startsWith('GOOGLE_AIO_')) {
    error.code = error.code.replace(/^GOOGLE_AIO_/, 'CLAUDE_');
    error.message = error.code;
  }
  return error;
}

export default { CLAUDE_ERROR, toClaudeError };
