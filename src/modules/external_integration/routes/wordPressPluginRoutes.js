import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import pluginAuth from '../middleware/pluginAuth.middleware.js';
import {
  projectIdBodyValidator,
  projectIdQueryValidator,
  pairPluginValidator,
  heartbeatValidator,
  formsSyncValidator,
  issuesQueryValidator,
  startFixValidator,
  fixIdValidator,
  decideFixValidator,
  signingKeyValidator,
} from '../validator/wordPressPluginValidator.js';
import { submitFormValidator } from '../validator/wordPressSubmissionValidator.js';
import {
  generatePairingToken,
  getPluginStatus,
  listForms,
  downloadPlugin,
  downloadSeoBridgePlugin,
  pairPlugin,
  heartbeat,
  syncForms,
  getIssues,
  startFix,
  getFix,
  decideFix,
  rotateSigningKey,
  disconnectPlugin,
  issueSigningKey,
} from '../controller/wordPressPluginController.js';
import { submitForm } from '../controller/wordPressSubmissionController.js';

const router = express.Router();

// ── Rate limiters — these are machine-to-machine endpoints, not
// user-click-driven, so limits are generous relative to the recommended
// 30-60 minute plugin cadence but still bound worst-case abuse. ──────────

const pairingTokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many pairing token requests. Please try again later.' },
});

const pairLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many pairing attempts. Please try again later.' },
});

const heartbeatLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30, // well above the recommended once-per-30-60-min cadence
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many heartbeat requests.' },
});

const formsSyncLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many form sync requests.' },
});

/**
 * Keyed by plugin installation, not IP (Section 31 — "do not globally
 * throttle all WordPress customers together"; many small WP sites can
 * share a hosting provider's outbound IP, so IP-keying would let one
 * customer's traffic exhaust another's budget). This requires
 * pluginAuth to have already run and set req.pluginInstallation — see the
 * route below, where pluginAuth is deliberately placed BEFORE this
 * limiter (the opposite order from heartbeat/forms-sync above, which
 * don't need per-plugin keying as critically). Falls back to IP only for
 * the pathological case where pluginAuth somehow didn't run — using the
 * library's own ipKeyGenerator() helper for that fallback, not req.ip
 * directly: express-rate-limit v8 validates against bare req.ip in a
 * custom keyGenerator because it doesn't normalize IPv6 addresses, which
 * could let an IPv6 client bypass the limit by varying its address within
 * the same /64 (caught at server startup as a ValidationError during
 * Phase 3B testing, not silently missed).
 */
const submissionLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60, // generous relative to genuine form-submission volume; bounds a compromised/looping plugin
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.pluginInstallation?.plugin_id || ipKeyGenerator(req.ip),
  // code: RATE_LIMITED (Section 31) — a stable field, not just message
  // text, so class-odito-cf7-capture.php's send_with_fallback() can queue
  // a 429 for retry without needing to parse this string.
  message: { success: false, message: 'Too many form submissions. Please try again shortly.', code: 'RATE_LIMITED' },
});

/**
 * GET /issues: keyed by plugin installation like submissionLimiter (pluginAuth runs first). Generous for an admin opening
 * the Issues page and the editor meta box, while bounding a looping plugin; the plugin is expected to cache with transients.
 */
const issuesLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.pluginInstallation?.plugin_id || ipKeyGenerator(req.ip),
  message: { ok: false, success: false, message: 'Too many issue requests. Please try again in a few minutes.', code: 'RATE_LIMITED' },
});

/** POST /fix: each accepted call can start an AI run. The daily cap (pluginFixService) bounds the cost; this bounds the noise. */
const fixLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.pluginInstallation?.plugin_id || ipKeyGenerator(req.ip),
  message: { ok: false, success: false, message: 'Too many fix requests. Please try again in a few minutes.', code: 'RATE_LIMITED' },
});

/** POST /fix/:runId/decision: one per click on Apply or Reject. */
const fixDecisionLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.pluginInstallation?.plugin_id || ipKeyGenerator(req.ip),
  message: { ok: false, success: false, message: 'Too many requests. Please try again in a few minutes.', code: 'RATE_LIMITED' },
});

/** GET /fix/:runId: polled every 5 seconds while a fix runs, so it has its own budget and never uses up issuesLimiter's. */
const fixStatusLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.pluginInstallation?.plugin_id || ipKeyGenerator(req.ip),
  message: { ok: false, success: false, message: 'Too many status requests. Please try again in a few minutes.', code: 'RATE_LIMITED' },
});

/** POST /signing-key: needed once per site, and once per rotation. */
const signingKeyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.pluginInstallation?.plugin_id || ipKeyGenerator(req.ip),
  message: { success: false, message: 'Too many key requests. Please try again later.', code: 'RATE_LIMITED' },
});

/**
 * Content-Length pre-check (Section 32 — payload size limits). The global
 * body parser (server.js, express.json({ limit: '50mb' })) already applies
 * to every route before this one runs, so this cannot prevent an oversized
 * body from being read into memory at the transport layer — a true
 * per-route parse-time limit would require restructuring server.js's
 * global middleware mount order, which is out of scope for this module.
 * What this DOES achieve: rejecting an oversized submission before it
 * reaches validation/normalization/DB work, and documenting the size
 * policy explicitly rather than silently inheriting the 50mb global
 * ceiling. The validator's own per-field length caps (50 fields x 5000
 * chars each, ~250KB worst case) are the tighter, more meaningful bound in
 * practice.
 */
const MAX_SUBMISSION_BYTES = 200 * 1024;
function limitSubmissionSize(req, res, next) {
  const contentLength = parseInt(req.headers['content-length'] || '0', 10);
  if (contentLength > MAX_SUBMISSION_BYTES) {
    return res.status(413).json({ success: false, message: 'Submission payload is too large.', code: 'INVALID_PAYLOAD' });
  }
  next();
}

// ── Odito dashboard routes (JWT + project ownership) ────────────────────

router.post('/pairing-token', auth, pairingTokenLimiter, projectIdBodyValidator, validateProjectAccess(), generatePairingToken);
router.get('/status', auth, projectIdQueryValidator, validateProjectAccess(), getPluginStatus);
router.get('/forms', auth, projectIdQueryValidator, validateProjectAccess(), listForms);
router.post('/rotate-key', auth, pairingTokenLimiter, projectIdBodyValidator, validateProjectAccess(), rotateSigningKey);
router.delete('/connection', auth, projectIdQueryValidator, validateProjectAccess(), disconnectPlugin);
router.get('/download', auth, downloadPlugin);
router.get('/seo-bridge/download', auth, downloadSeoBridgePlugin);

// ── Plugin -> Odito routes. NOT JWT-gated — identity comes from the
// pairing token (pair) or the plugin credential (heartbeat, forms/sync via
// pluginAuth middleware), never from a client-supplied project ID. ──────

router.post('/pair', pairLimiter, pairPluginValidator, pairPlugin);
router.post('/heartbeat', heartbeatLimiter, pluginAuth, heartbeatValidator, heartbeat);
// A key for Odito's own signed requests to the site: the first one, or a rotation.
router.post('/signing-key', pluginAuth, signingKeyLimiter, signingKeyValidator, issueSigningKey);
router.post('/forms/sync', formsSyncLimiter, pluginAuth, formsSyncValidator, syncForms);
// pluginAuth runs BEFORE the limiter here (opposite order from the two
// routes above) so submissionLimiter can key by plugin installation.
router.post('/submissions', limitSubmissionSize, pluginAuth, submissionLimiter, submitFormValidator, submitForm);
// On-Page issues for the plugin's Issues page / editor meta box. The project comes from the installation, never the request.
router.get('/issues', pluginAuth, issuesLimiter, issuesQueryValidator, getIssues);
// "Fix with AI": starts an agent run as the project's owner. Every change needs a person's approval: in Odito, or by an
// administrator of this site through /decision.
router.post('/fix', pluginAuth, fixLimiter, startFixValidator, startFix);
router.get('/fix/:runId', pluginAuth, fixStatusLimiter, fixIdValidator, getFix);
router.post('/fix/:runId/decision', pluginAuth, fixDecisionLimiter, decideFixValidator, decideFix);

export default router;
