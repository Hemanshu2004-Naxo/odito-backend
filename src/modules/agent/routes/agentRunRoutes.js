import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { startRunHandler, listRunsHandler, getRunHandler, cancelRunHandler, listConversationsHandler, getConversationHandler } from '../controller/agentRunController.js';

/**
 * AI SEO agent run routes, mounted at /api/projects (same conventions as agentChangeRoutes.js):
 * `auth` per route (never router.use), validateProjectAccess() checks the :projectId owner and refuses a different
 * project id in body/query (400 PROJECT_ID_CONFLICT); handlers use req.projectId only.
 *
 * Starting a run is rate-limited twice: here (per user, in memory: 10 per hour) and in the runner (per user, in the
 * database, AGENT_RUN_STARTS_PER_USER_PER_HOUR), so the limit also holds across instances.
 */
const startLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || ipKeyGenerator(req.ip)),
  message: { success: false, message: 'Too many agent runs started. Please try again later.', code: 'RATE_LIMITED' },
});

const router = express.Router();

router.post('/:projectId/agent/runs', auth, startLimiter, validateProjectAccess(), startRunHandler);
router.get('/:projectId/agent/runs', auth, validateProjectAccess(), listRunsHandler);
router.get('/:projectId/agent/runs/:runId', auth, validateProjectAccess(), getRunHandler);
router.post('/:projectId/agent/runs/:runId/cancel', auth, validateProjectAccess(), cancelRunHandler);
router.get('/:projectId/agent/conversations', auth, validateProjectAccess(), listConversationsHandler);
router.get('/:projectId/agent/conversations/:conversationId', auth, validateProjectAccess(), getConversationHandler);

export default router;
