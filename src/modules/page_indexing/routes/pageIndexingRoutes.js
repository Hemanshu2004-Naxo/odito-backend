import express from 'express';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { handleExportUpload } from '../middleware/exportUpload.js';
import { exportCsv, markFixed, progress, readQuery, recheck, requireUrlId, start, summary, upload, urls, withProperty } from '../controller/pageIndexingController.js';

/**
 * Mounted at /api/projects (routes/index.js). Every route: signed in, and the project belongs to the user.
 *   POST /:projectId/page-indexing/scan                 start a scan (the work runs in the background worker)
 *   GET  /:projectId/page-indexing/progress             total, done, remaining, quota used today
 *   GET  /:projectId/page-indexing/summary              reasons with page count and trend
 *   GET  /:projectId/page-indexing/urls                 ?reason= &coverage= &search= &page= &limit=
 *   POST /:projectId/page-indexing/urls/:urlId/recheck  inspect one URL again (queued)
 *   PUT  /:projectId/page-indexing/urls/:urlId/fixed    { fixed: boolean }
 *   POST /:projectId/page-indexing/import               multipart "file": Search Console export, CSV or ZIP
 *   GET  /:projectId/page-indexing/export               CSV, same filters as /urls
 */
const router = express.Router();
const limiter = (max) => rateLimit({ standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => String(req.user?._id || 'anonymous'), windowMs: 15 * 60_000, max, message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please try again shortly.' } });
const read = limiter(1200); // the page asks for progress every few seconds during a scan
const write = limiter(120);
const files = limiter(30);

function requireValidProjectId(req, res, next) {
  if (!mongoose.isValidObjectId(req.params.projectId)) return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'A valid projectId is required' });
  return next();
}
const own = [auth, requireValidProjectId, validateProjectAccess()];
const base = '/:projectId/page-indexing';

router.post(`${base}/scan`, ...own, write, withProperty({ needConnection: true }), start);
router.get(`${base}/progress`, ...own, read, withProperty(), progress);
router.get(`${base}/summary`, ...own, read, withProperty(), summary);
router.get(`${base}/urls`, ...own, read, withProperty(), readQuery, urls);
router.post(`${base}/urls/:urlId/recheck`, ...own, write, requireUrlId, withProperty({ needConnection: true }), recheck);
router.put(`${base}/urls/:urlId/fixed`, ...own, write, requireUrlId, withProperty(), markFixed);
router.post(`${base}/import`, ...own, files, withProperty({ needConnection: true }), handleExportUpload, upload);
router.get(`${base}/export`, ...own, files, withProperty(), readQuery, exportCsv);

export default router;
