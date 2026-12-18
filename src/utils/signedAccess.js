/**
 * Signed access to private files and Quick Audits, for people who cannot send a login header (a <video> tag, a client opening a
 * shared link, an anonymous Quick Audit visitor).
 *
 * Both are HMACs, so nothing is stored: no database field, no migration. The signing keys are derived from JWT_SECRET with HKDF,
 * one per purpose, so a video signature can never double as an audit key (or as a login token), and there is no new setting.
 * Changing JWT_SECRET invalidates every link and key, the same way it ends every login.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'crypto';

/** How long a link works while the owner is on the page, and how long a copied link works. */
export const VIDEO_VIEW_TTL_S = 60 * 60;
export const VIDEO_SHARE_TTL_S = 7 * 24 * 60 * 60;

/** Expiry is rounded up to 5 minutes, so re-reading the API gives the player the same link instead of restarting the video. */
const EXPIRY_STEP_S = 5 * 60;

const VIDEO_FILE_RE = /^[A-Za-z0-9_-]{1,100}\.mp4$/;

function hmac(purpose, value) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required to sign links');
  const key = Buffer.from(hkdfSync('sha256', secret, '', `odito:${purpose}:v1`, 32));
  return createHmac('sha256', key).update(value).digest('base64url');
}

function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Add an expiring signature to a stored `<backend>/videos/<file>.mp4` URL. Call it only after checking who is asking. */
export function signVideoUrl(storedUrl, ttlSeconds = VIDEO_VIEW_TTL_S, nowMs = Date.now()) {
  if (!storedUrl) return null;
  let url;
  try { url = new URL(storedUrl); } catch { return null; }
  const file = url.pathname.split('/').pop();
  if (!VIDEO_FILE_RE.test(file)) return null;
  const exp = Math.ceil((nowMs / 1000 + ttlSeconds) / EXPIRY_STEP_S) * EXPIRY_STEP_S;
  url.search = new URLSearchParams({ exp: String(exp), sig: hmac('video', `${file}:${exp}`) }).toString();
  return url.toString();
}

/** The two links every video answer carries: one to play now, one for "Copy link". */
export function videoLinks(storedUrl) {
  return { videoUrl: signVideoUrl(storedUrl, VIDEO_VIEW_TTL_S), shareUrl: signVideoUrl(storedUrl, VIDEO_SHARE_TTL_S) };
}

export function isValidVideoLink(file, exp, sig, nowMs = Date.now()) {
  if (!VIDEO_FILE_RE.test(String(file)) || typeof exp !== 'string' || !/^\d{1,12}$/.test(exp)) return false;
  if (!sameText(sig, hmac('video', `${file}:${exp}`))) return false;
  return Number(exp) * 1000 > nowMs;
}

/** The secret that goes with one Quick Audit. Only the answer to the request that created the audit contains it. */
export function quickAuditKey(auditId) {
  return hmac('quick-audit', String(auditId).toLowerCase());
}

/**
 * Express guard for the Quick Audit routes, which work without an account. The audit id alone is not proof: ids are partly
 * predictable. The key comes in the X-Audit-Key header, never in the URL. The answer is the same whether or not the audit exists.
 */
export function requireQuickAuditKey(readId) {
  return (req, res, next) => {
    const id = readId(req);
    if (id && sameText(req.get('x-audit-key'), quickAuditKey(id))) return next();
    return res.status(403).json({
      success: false,
      error: 'audit_key_required',
      message: 'This audit can no longer be opened from here. Please run the audit again.',
    });
  };
}
