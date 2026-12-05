import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import {
  connectWix, getWixStatus, testWixConnection, disconnectWix, getHomepageSeo, proposeHomepageSeo, recheckWixChange,
} from '../controller/wixController.js';

/**
 * Wix connection routes, mounted at /api/wix. projectId travels in the body or query of every route and is checked
 * by validateProjectAccess() before any handler runs. Calls that reach Wix or the public site are rate-limited per
 * user (each one is several outbound requests).
 */
const userKey = (req) => String(req.user?._id || req.user?.id || ipKeyGenerator(req.ip));
const outboundLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many Wix requests. Please try again shortly.' },
});
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many changes. Please try again shortly.' },
});

const router = express.Router();
router.use(auth);

router.post('/connect', writeLimiter, validateProjectAccess(), connectWix);
router.get('/status', validateProjectAccess(), getWixStatus);
router.post('/test', outboundLimiter, validateProjectAccess(), testWixConnection);
router.delete('/disconnect', validateProjectAccess(), disconnectWix);
router.get('/homepage-seo', outboundLimiter, validateProjectAccess(), getHomepageSeo);
router.post('/homepage-seo/propose', writeLimiter, validateProjectAccess(), proposeHomepageSeo);
router.post('/changes/:changeId/recheck', outboundLimiter, validateProjectAccess(), recheckWixChange);

export default router;
