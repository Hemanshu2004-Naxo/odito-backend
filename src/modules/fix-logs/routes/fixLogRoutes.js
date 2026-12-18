import express from 'express';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { markFixed, reopenIssue, getFixLogs, getFixedUrls, requireFixLogAccess, requirePlainValues } from '../controller/fixLogController.js';

const router = express.Router();

// Deprecation warning middleware
router.use((req, res, next) => {
  res.setHeader('Warning', '299 - "This endpoint is deprecated. Please use /tasks endpoints instead."');
  console.warn(`[DEPRECATED] Request to legacy endpoint: ${req.originalUrl || req.url}`);
  next();
});

router.use(auth);
router.use(requirePlainValues);

router.post('/fix',         validateProjectAccess(), markFixed);
router.post('/reopen',      requireFixLogAccess, reopenIssue);
router.get('/fixed-urls',   validateProjectAccess(), getFixedUrls);
router.get('/',             validateProjectAccess(), getFixLogs);

export default router;
