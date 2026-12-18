/**
 * POST /api/security/csp-report: browsers send the website's Content-Security-Policy reports here (security hardening
 * step 5). While the policy is report-only these show what it WOULD block; once they stay clean for a week the policy
 * can be switched to blocking (frontend/next.config.mjs).
 *
 * Public (browsers send no login), rate limited, small bodies only. Each distinct (directive, blocked host, page) is
 * logged once per hour to the server log; nothing is stored in the database.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { LoggerUtil } from '../utils/LoggerUtil.js';

const router = express.Router();
const seen = new Map();
const DEDUPE_MS = 60 * 60 * 1000;
const MAX_SEEN = 5000;

const hostOf = (value) => {
  if (!value || typeof value !== 'string') return null;
  try { return new URL(value).host || value.slice(0, 80); } catch { return value.slice(0, 80); }
};
const pathOf = (value) => {
  try { return new URL(value).pathname.slice(0, 200); } catch { return null; }
};

/** Both report formats: the old {"csp-report": {...}} body and the Reporting API's [{type, body}] list. */
export function normalizeCspReports(body) {
  const items = Array.isArray(body) ? body.filter((r) => r?.type === 'csp-violation').map((r) => r.body) : [body?.['csp-report']];
  return items.filter((r) => r && typeof r === 'object').slice(0, 20).map((r) => ({
    directive: String(r['effective-directive'] || r.effectiveDirective || r['violated-directive'] || r.violatedDirective || '').slice(0, 60),
    blocked: hostOf(r['blocked-uri'] || r.blockedURL),
    page: pathOf(r['document-uri'] || r.documentURL),
  }));
}

router.post('/csp-report',
  rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, handler: (req, res) => res.status(204).end() }),
  express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }),
  (req, res) => {
    const now = Date.now();
    for (const report of normalizeCspReports(req.body)) {
      const key = `${report.directive}|${report.blocked}|${report.page}`;
      if (now - (seen.get(key) || 0) < DEDUPE_MS) continue;
      if (seen.size >= MAX_SEEN) seen.clear();
      seen.set(key, now);
      LoggerUtil.warn('CSP report (would block)', report);
    }
    res.status(204).end();
  });

export default router;
