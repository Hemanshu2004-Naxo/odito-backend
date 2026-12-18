import express from 'express';
import { getHomepageAuditPdfDataController, generateHomepageAuditPdfController } from '../controller/homepageAuditPdfController.js';
import { requireQuickAuditKey } from '../../../utils/signedAccess.js';

const router = express.Router();

// No login: every route needs the audit's own key (X-Audit-Key).
const auditKey = requireQuickAuditKey((req) => req.params.auditId);

// GET /homepage-audit-pdf/:auditId/data — data layer only, no PDF generation,
// no download, no job route yet.
router.get('/:auditId/data', auditKey, getHomepageAuditPdfDataController);

// POST /homepage-audit-pdf/:auditId/generate — generate PDF using Puppeteer
router.post('/:auditId/generate', auditKey, generateHomepageAuditPdfController);

export default router;
