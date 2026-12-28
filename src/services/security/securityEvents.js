/**
 * Security event log writer (security hardening step 5). Two ways in:
 *   - recordSecurityEvent(event, fields): direct calls, and LoggerUtil.security() for the events the code already reported.
 *   - securityEventRecorder: Express middleware on /api that records the account routes in ACCOUNT_EVENTS and every
 *     change made through an admin-only route, once the response is finished (so the outcome is known).
 *
 * Rules: never stores passwords, tokens, one-time codes, keys or cookies (sanitize below); never blocks or fails the
 * request (fire and forget, errors swallowed); writes nothing when the database is not connected (unit tests).
 */
import mongoose from 'mongoose';
import SecurityEvent from '../../modules/user/model/SecurityEvent.js';

/** [method, path under /api, event]. Only these account routes are recorded; GET requests never are. */
export const ACCOUNT_EVENTS = Object.freeze([
  ['POST', '/auth/register', 'account_registered'],
  ['POST', '/auth/login', 'login'],
  ['POST', '/auth/oauth/google/callback', 'login_google'],
  ['POST', '/auth/verify-email-otp', 'email_verified'],
  ['POST', '/auth/forgot-password', 'password_reset_requested'],
  ['POST', '/auth/verify-reset-otp', 'password_reset_code_checked'],
  ['POST', '/auth/reset-password', 'password_reset'],
  ['POST', '/auth/change-password', 'password_changed'],
  ['PUT', '/auth/profile', 'profile_updated'],
  ['POST', '/auth/logout-all', 'logged_out_all_devices'],
  ['POST', '/auth/account/delete/verify', 'account_deletion_verified'],
  ['DELETE', '/auth/account', 'account_deleted'],
]);

const SECRET_KEY_RE = /pass|token|secret|otp|authorization|cookie|apikey|api_key|signature|^key$|credential/i;
const MAX_STRING = 300;

/** Copy of `value` with secret-looking keys removed and long strings cut. Depth-limited. */
export function sanitizeDetails(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (mongoose.isValidObjectId(value) && typeof value.toHexString === 'function') return value.toHexString();
  if (depth >= 3) return '[nested]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeDetails(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = sanitizeDetails(v, depth + 1);
  }
  return out;
}

const asObjectId = (id) => {
  const s = id == null ? null : String(id._id || id);
  return s && mongoose.isValidObjectId(s) ? new mongoose.Types.ObjectId(s) : null;
};
const cleanEmail = (e) => (typeof e === 'string' && e.length <= 254 ? e.trim().toLowerCase() : null);

let indexesEnsured = null;

/** Fire and forget. Resolves to true when a record was written (tests use this); never rejects. */
export async function recordSecurityEvent(event, { outcome = 'info', status = null, userId = null, email = null, req = null, details } = {}) {
  try {
    if (mongoose.connection.readyState !== 1) return false;
    // autoIndex may be off in production: make sure the one-year TTL index exists (idempotent, once per process).
    indexesEnsured ||= SecurityEvent.createIndexes().catch(() => { indexesEnsured = null; });
    await SecurityEvent.collection.insertOne({
      at: new Date(),
      event: String(event).slice(0, 100),
      outcome,
      status,
      userId: asObjectId(userId ?? req?.user?._id ?? req?.user?.id),
      email: cleanEmail(email),
      ip: req?.ip || null,
      userAgent: req?.get?.('user-agent')?.slice(0, MAX_STRING) || null,
      method: req?.method || null,
      path: req ? String(req.originalUrl || req.url || '').split('?')[0].slice(0, MAX_STRING) : null,
      ...(details && Object.keys(details).length ? { details: sanitizeDetails(details) } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

const accountEventFor = (method, path) => ACCOUNT_EVENTS.find(([m, p]) => m === method && (path === p || path === `${p}/`))?.[2] || null;

/** Mount once on /api, before the routers. */
export function securityEventRecorder(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const event = accountEventFor(req.method, req.path);
  const email = event ? req.body?.email : null; // read now: some handlers change req.body
  res.on('finish', () => {
    // requireAdmin() / requireSystemAdmin() set req.adminAction when they let an admin through.
    const name = event || (req.adminAction ? 'admin_action' : null);
    if (!name) return;
    const outcome = res.statusCode < 400 ? 'success' : 'failure';
    const details = name === 'admin_action' ? { body: req.body } : undefined;
    recordSecurityEvent(name, { outcome, status: res.statusCode, email, req, details });
  });
  return next();
}
