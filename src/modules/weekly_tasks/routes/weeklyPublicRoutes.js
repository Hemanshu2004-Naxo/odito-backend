import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { unsubscribe } from '../service/notify.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * PUBLIC Weekly Tasks routes (no sign-in): the one-click unsubscribe from the weekly plan email.
 * Must be mounted OUTSIDE /projects (e.g. router.use('/weekly-email', weeklyPublicRoutes) in routes/index.js), because
 * a router mounted at /projects runs `auth` for every /projects/* request. The signed token only turns the weekly
 * email off for one project; it reveals and changes nothing else. 30 requests per 15 minutes per IP.
 */
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => ipKeyGenerator(req.ip),
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please try again shortly.' },
});

const router = express.Router();

/** POST /api/weekly-email/unsubscribe  body { token } */
router.post('/unsubscribe', limiter, async (req, res) => {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token : null;
    const r = await unsubscribe(token);
    if (!r.ok) return res.status(400).json({ success: false, code: 'INVALID_TOKEN', message: 'This unsubscribe link is not valid.' });
    return res.json({ success: true, message: 'You will no longer get the weekly tasks email for this project.' });
  } catch (error) {
    LoggerUtil.error('weekly email unsubscribe failed', { name: error?.name });
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' });
  }
});

export default router;
