import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { getToolsHandler, getPoliciesHandler, putPoliciesHandler, listDraftsHandler, discardDraftHandler, getCapabilitiesHandler } from '../controller/agentSettingsController.js';

/**
 * Agent settings routes (Phase 5), mounted at /api/projects. Same conventions as agentChangeRoutes.js: `auth` per
 * route, validateProjectAccess() (owner check + PROJECT_ID_CONFLICT), handlers use req.projectId only.
 * Writes (policy changes, draft discard) share the agent change-route budget: 20 per 15 minutes per user.
 */
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || ipKeyGenerator(req.ip)),
  message: { success: false, message: 'Too many changes. Please try again shortly.', code: 'RATE_LIMITED' },
});

const router = express.Router();

router.get('/:projectId/agent/tools', auth, validateProjectAccess(), getToolsHandler);
// What the agent can fix (capabilities.js): which audit issues get "Fix with AI", page or site scope, manual steps.
router.get('/:projectId/agent/capabilities', auth, validateProjectAccess(), getCapabilitiesHandler);
router.get('/:projectId/agent/policies', auth, validateProjectAccess(), getPoliciesHandler);
router.put('/:projectId/agent/policies', auth, writeLimiter, validateProjectAccess(), putPoliciesHandler);
router.get('/:projectId/agent/review-drafts', auth, validateProjectAccess(), listDraftsHandler);
router.post('/:projectId/agent/review-drafts/:draftId/discard', auth, writeLimiter, validateProjectAccess(), discardDraftHandler);

export default router;
