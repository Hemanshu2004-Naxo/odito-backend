import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { listChanges, countChanges, getChange, approveChange, rejectChange, undoChange, reapplyChange } from '../controller/agentChangeController.js';
import { listRunSuggestions, dislikeSuggestion, chooseSuggestion } from '../controller/agentSuggestionController.js';

/**
 * AI SEO agent change routes, mounted at /api/projects.
 *
 * `auth` is attached to each route, NOT with router.use(auth): several routers share the /projects prefix, and a
 * router-wide auth would also run for requests meant for routers mounted after this one (same hazard as the
 * /wordpress mount documented in routes/index.js). validateProjectAccess() checks the :projectId owner and rejects a
 * request carrying a different project id in its body or query (400 PROJECT_ID_CONFLICT); handlers use req.projectId only.
 *
 * Writes (approve = approve + execute, reject, undo, reapply) share the existing fix-route budget: 20 per 15 minutes, per user.
 */
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || ipKeyGenerator(req.ip)),
  message: { success: false, message: 'Too many change actions. Please try again shortly.', code: 'RATE_LIMITED' },
});

const router = express.Router();

router.get('/:projectId/agent/changes', auth, validateProjectAccess(), listChanges);
// Before /changes/:changeId, which would otherwise take 'counts' as a change id.
router.get('/:projectId/agent/changes/counts', auth, validateProjectAccess(), countChanges);
router.get('/:projectId/agent/changes/:changeId', auth, validateProjectAccess(), getChange);
router.post('/:projectId/agent/changes/:changeId/approve', auth, writeLimiter, validateProjectAccess(), approveChange);
router.post('/:projectId/agent/changes/:changeId/reject', auth, writeLimiter, validateProjectAccess(), rejectChange);
router.post('/:projectId/agent/changes/:changeId/undo', auth, writeLimiter, validateProjectAccess(), undoChange);
router.post('/:projectId/agent/changes/:changeId/reapply', auth, writeLimiter, validateProjectAccess(), reapplyChange);
// Suggestions the owner reviews in the chat (like / another one / pick one) before they reach the change log.
router.get('/:projectId/agent/runs/:runId/suggestions', auth, validateProjectAccess(), listRunSuggestions);
router.post('/:projectId/agent/suggestions/:suggestionId/dislike', auth, writeLimiter, validateProjectAccess(), dislikeSuggestion);
router.post('/:projectId/agent/suggestions/:suggestionId/choose', auth, writeLimiter, validateProjectAccess(), chooseSuggestion);

export default router;
