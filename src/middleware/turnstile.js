/**
 * Cloudflare Turnstile check (security hardening step 5) for public forms that bots abuse: sign-up, forgot password and
 * starting a Quick Audit (each audit costs provider fees). The website's widget puts its one-time token in the
 * X-Turnstile-Token header; this asks Cloudflare whether it is genuine before the route runs.
 *
 * TURNSTILE_SECRET_KEY (backend .env) turns it on. Without it: production refuses these forms (fails closed),
 * development and tests let them through with one warning.
 * Docs: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 */
import { randomUUID } from 'node:crypto';
import { recordSecurityEvent } from '../services/security/securityEvents.js';

export const TURNSTILE_HEADER = 'x-turnstile-token';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TOKEN_LENGTH = 2048;
const TIMEOUT_MS = 8000;

let warnedMissing = false;
const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/** Asks Cloudflare about one token. Resolves to { success, errorCodes }; throws when Cloudflare cannot be reached. */
export async function verifyTurnstileToken(token, { secret, remoteip, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(SITEVERIFY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret, response: token, ...(remoteip ? { remoteip } : {}), idempotency_key: randomUUID() }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`siteverify HTTP ${res.status}`);
  const data = await res.json();
  return { success: data?.success === true, errorCodes: Array.isArray(data?.['error-codes']) ? data['error-codes'] : [] };
}

/** Express middleware. `name` only labels the security log entry (e.g. 'register'). */
export function requireTurnstile(name, { fetchImpl } = {}) {
  return async (req, res, next) => {
    const secret = (process.env.TURNSTILE_SECRET_KEY || '').trim();
    if (!secret) {
      if (process.env.NODE_ENV === 'production') {
        return refuse(res, 503, 'CAPTCHA_NOT_CONFIGURED', 'This form is temporarily unavailable. Please try again later.');
      }
      if (!warnedMissing) {
        warnedMissing = true;
        console.warn('[turnstile] TURNSTILE_SECRET_KEY is not set: the CAPTCHA check is skipped outside production.');
      }
      return next();
    }

    const token = req.get(TURNSTILE_HEADER);
    if (!token || token.length > MAX_TOKEN_LENGTH) {
      return refuse(res, 400, 'CAPTCHA_REQUIRED', 'Please complete the security check and try again.');
    }

    let result;
    try {
      result = await verifyTurnstileToken(token, { secret, remoteip: req.ip, fetchImpl });
    } catch (error) {
      console.error('[turnstile] could not reach Cloudflare:', error.message);
      return refuse(res, 503, 'CAPTCHA_UNAVAILABLE', 'The security check could not be completed. Please try again in a moment.');
    }
    if (!result.success) {
      recordSecurityEvent('captcha_failed', { outcome: 'failure', status: 403, req, details: { form: name, errorCodes: result.errorCodes } });
      return refuse(res, 403, 'CAPTCHA_FAILED', 'The security check failed. Please try again.');
    }
    return next();
  };
}
