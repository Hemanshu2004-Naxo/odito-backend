import jwt from 'jsonwebtoken';

/**
 * Web session cookie (security step 6).
 *
 * The browser keeps the login in an HttpOnly cookie that page scripts cannot read, instead of localStorage.
 * The `Authorization: Bearer` header still works and wins when present: the mobile app, workers and the
 * server-side PDF renderer use it.
 *
 * Cookie-authenticated writes (POST/PUT/PATCH/DELETE) must come from an allowed origin (CSRF guard):
 * the Origin header, or the Referer when Origin is missing, has to match CORS_ORIGIN / FRONTEND_URL.
 *
 * Env:
 *   AUTH_COOKIE_SAMESITE  lax (default) | strict | none (none needs HTTPS; only for a frontend on another site)
 *   AUTH_COOKIE_DOMAIN    optional, e.g. .oditoai.com to share with a sub-domain API
 *   AUTH_COOKIE_SECURE    true/false; default true in production
 */
export const AUTH_COOKIE_NAME = 'odito_session';
const FALLBACK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function cookieBaseOptions() {
  const sameSiteEnv = String(process.env.AUTH_COOKIE_SAMESITE || 'lax').toLowerCase();
  const sameSite = ['lax', 'strict', 'none'].includes(sameSiteEnv) ? sameSiteEnv : 'lax';
  const secureEnv = process.env.AUTH_COOKIE_SECURE;
  let secure = secureEnv != null && secureEnv !== '' ? secureEnv === 'true' : process.env.NODE_ENV === 'production';
  if (sameSite === 'none') secure = true; // browsers refuse SameSite=None without Secure
  const options = { httpOnly: true, secure, sameSite, path: '/' };
  if (process.env.AUTH_COOKIE_DOMAIN) options.domain = process.env.AUTH_COOKIE_DOMAIN;
  return options;
}

/** Cookie lifetime = the token's own lifetime, so the cookie never outlives the token. */
function maxAgeFor(token) {
  const decoded = jwt.decode(token);
  if (decoded && typeof decoded.exp === 'number') {
    const ms = decoded.exp * 1000 - Date.now();
    if (ms > 0) return ms;
  }
  return FALLBACK_MAX_AGE_MS;
}

export function setAuthCookie(res, token) {
  if (!res || typeof res.cookie !== 'function' || !token) return;
  res.cookie(AUTH_COOKIE_NAME, token, { ...cookieBaseOptions(), maxAge: maxAgeFor(token) });
}

export function clearAuthCookie(res) {
  if (!res || typeof res.clearCookie !== 'function') return;
  res.clearCookie(AUTH_COOKIE_NAME, cookieBaseOptions());
}

/** Reads one cookie from a raw Cookie header (no cookie-parser dependency). */
export function readCookie(cookieHeader, name = AUTH_COOKIE_NAME) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

/** The request's login token: Bearer header first, then the session cookie. */
export function extractRequestToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) return { token, source: 'header' };
  }
  const cookieToken = readCookie(req?.headers?.cookie);
  if (cookieToken) return { token: cookieToken, source: 'cookie' };
  return { token: null, source: null };
}

export function allowedOrigins() {
  const list = [process.env.CORS_ORIGIN, process.env.FRONTEND_URL, process.env.AUTH_ALLOWED_ORIGINS]
    .filter(Boolean)
    .flatMap((value) => String(value).split(','))
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set(list);
}

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * CSRF guard for cookie-authenticated requests. Header-authenticated (Bearer) and safe-method requests pass.
 * @returns {boolean} true when the request may go on
 */
export function isCookieRequestFromAllowedOrigin(req) {
  if (SAFE_METHODS.has(String(req.method || 'GET').toUpperCase())) return true;
  const origin = req.headers?.origin;
  const candidate = origin && origin !== 'null' ? originOf(origin) : originOf(req.headers?.referer);
  if (!candidate) return false;
  const allowed = allowedOrigins();
  if (allowed.has(candidate)) return true;
  // Same origin as the API itself (a frontend served through the same host by a reverse proxy).
  const host = req.headers?.host;
  return !!host && (candidate === `https://${host}` || candidate === `http://${host}`);
}
