/**
 * Deny by default: every /api request needs a signed-in user, unless it is on PUBLIC_API below.
 *
 * The routes keep their own checks (auth, project ownership, admin, worker secret, plugin key, audit key, signatures). This gate is
 * the second layer that catches the route someone forgets to protect, and it removes the old reliance on router order (some routes
 * were only protected because a different router mounted earlier on the same path happened to check the login first).
 *
 * To make a route public, add it here with the reason and the check it still has. src/middleware/publicApi.test.js walks every
 * route and fails if one answers without a login while it is not on this list.
 */
import auth from '../modules/user/middleware/auth.js';
import { WORKER_SECRET_HEADER, requireWorkerAuth } from './workerAuth.js';

/** [method, path under /api, why it is open and what still guards it]. ':x' matches one path segment. */
export const PUBLIC_API = Object.freeze([
  // Signing in and recovering an account: there is no login yet. Rate limited in authRoutes.js.
  ['POST', '/auth/register', 'sign up'],
  ['POST', '/auth/login', 'log in'],
  ['POST', '/auth/refresh', 'refresh token in the request'],
  ['POST', '/auth/session/clear', 'only removes the session cookie'],
  ['POST', '/auth/verify-email-otp', 'one-time code'],
  ['POST', '/auth/generate-email-otp', 'sends a code to the address'],
  ['POST', '/auth/resend-verification', 'sends a code to the address'],
  ['POST', '/auth/forgot-password', 'sends a code to the address'],
  ['POST', '/auth/verify-reset-otp', 'one-time code'],
  ['GET', '/auth/validate-reset-token', 'reset token'],
  ['POST', '/auth/reset-password', 'reset token'],
  ['GET', '/auth/oauth/google/callback', 'Google sign-in, verified Google ID token'],
  ['POST', '/auth/oauth/google/callback', 'Google sign-in, verified Google ID token'],

  // Public information and email links.
  ['GET', '/plans', 'pricing'],
  ['POST', '/security/csp-report', 'browser CSP reports; rate limited, logged only (cspReport.js)'],
  ['POST', '/weekly-email/unsubscribe', 'signed token, one project'],

  // Quick Audit on the public website. Rate limited; reading or changing a saved audit needs its own key (signedAccess.js).
  ['POST', '/homepage-audit', 'Quick Audit'],
  ['PATCH', '/homepage-audit/:id', 'audit key'],
  ['POST', '/external/homepage-audit', 'Quick Audit'],
  ['POST', '/external/audit/free', 'Quick Audit'],
  ['PATCH', '/external/homepage-audit/:id', 'audit key'],
  ['GET', '/external/homepage-audit/:id/keywords', 'audit key'],
  ['POST', '/external/homepage-audit-video', 'audit key'],
  ['GET', '/external/homepage-audit-video/:id', 'audit key'],
  ['GET', '/homepage-audit-pdf/:id/data', 'audit key'],
  ['POST', '/homepage-audit-pdf/:id/generate', 'audit key'],
  ['POST', '/homepage-pagespeed', 'Quick Audit'],
  ['POST', '/external/homepage-pagespeed', 'Quick Audit'],
  ['POST', '/external/local-seo', 'Quick Audit'],
  ['POST', '/external/discover-business', 'Quick Audit'],
  ['POST', '/external/search-businesses', 'Quick Audit'],
  ['POST', '/accessibility/fast-audit', 'Quick Audit'],

  // Called by other systems, each with its own proof.
  ['POST', '/wordpress/plugin/pair', 'one-time pairing token'],
  ['POST', '/wordpress/plugin/heartbeat', 'plugin id + secret (pluginAuth)'],
  ['POST', '/wordpress/plugin/signing-key', 'plugin id + secret (pluginAuth)'],
  ['POST', '/wordpress/plugin/forms/sync', 'plugin id + secret (pluginAuth)'],
  ['POST', '/wordpress/plugin/submissions', 'plugin id + secret (pluginAuth)'],
  ['GET', '/wordpress/plugin/issues', 'plugin id + secret (pluginAuth)'],
  ['POST', '/wordpress/plugin/fix', 'plugin id + secret (pluginAuth)'],
  ['GET', '/wordpress/plugin/fix/:runId', 'plugin id + secret (pluginAuth)'],
  ['POST', '/wordpress/plugin/fix/:runId/decision', 'plugin id + secret (pluginAuth)'],
  ['GET', '/social/meta/callback', 'Meta returns here; one-time OAuth state'],
  ['GET', '/serp-standard/pingback', 'DataForSEO; secret token'],
]);

// Outside this gate on purpose, mounted before it in server.js: /healthz, /readyz (health), /metrics (bearer token) and
// /api/subscription/webhook (Stripe signature). Worker calls (x-worker-secret) are checked below instead of a user login.

const toRegex = (path) => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z]+/g, '[^/]+')}/?$`);
const COMPILED = PUBLIC_API.map(([method, path]) => [method, toRegex(path)]);

/** True when a request to `path` (relative to /api) may go on without a login. */
export function isPublicApi(method, path) {
  const m = method === 'HEAD' ? 'GET' : method;
  return COMPILED.some(([pm, rx]) => pm === m && rx.test(path));
}

/** Mount once, on /api, before every /api router. */
export function requireLoginUnlessPublic(req, res, next) {
  if (req.method === 'OPTIONS' || isPublicApi(req.method, req.path)) return next();
  // The Python and video workers have no user; they prove themselves with the shared secret. A wrong secret is refused here.
  if (req.get(WORKER_SECRET_HEADER)) return requireWorkerAuth(req, res, next);
  return auth(req, res, next);
}
