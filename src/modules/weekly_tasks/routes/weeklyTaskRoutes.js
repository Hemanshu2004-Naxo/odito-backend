import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import {
  getCurrentPlan, listPlans, generateNow, getTask, previewTask, approveTask, applyTask, undoTask, markTaskDone, unmarkTask,
  skipTask, snoozeTask, agentHandoff, getSettings, putSettings, getPlan, getWeeklyVideo, createWeeklyVideo,
} from '../controller/weeklyTaskController.js';

/**
 * Weekly Tasks routes, mounted at /api/projects (same as the agent routers). `auth` is attached per route, never with
 * router.use(auth), because several routers share the /projects prefix. validateProjectAccess() checks :projectId's
 * owner; handlers use req.projectId only.
 *
 * Limits per user: writes (preview/approve/apply/undo/mark) 20 per 15 min — the same budget as the agent and Task fix
 * routes; generate 10 per hour. Per-SITE write limits live in the service (task_events counts).
 */
const keyGenerator = (req) => String(req.user?._id || req.user?.id || ipKeyGenerator(req.ip));
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator,
  message: { success: false, message: 'Too many task actions. Please try again shortly.', code: 'RATE_LIMITED' },
});
const generateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, keyGenerator,
  message: { success: false, message: 'Too many plan requests. Please try again later.', code: 'RATE_LIMITED' },
});

// A render takes minutes of worker time: 6 per hour per user is plenty for "regenerate after I changed things".
const videoLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 6, standardHeaders: true, legacyHeaders: false, keyGenerator,
  message: { success: false, message: 'Too many video requests. Please try again later.', code: 'RATE_LIMITED' },
});

const router = express.Router();

router.get('/:projectId/weekly-plans/current', auth, validateProjectAccess(), getCurrentPlan);
router.get('/:projectId/weekly-plans', auth, validateProjectAccess(), listPlans);
router.post('/:projectId/weekly-plans/generate', auth, generateLimiter, validateProjectAccess(), generateNow);
// Before '/:planId' so "current" is never read as a plan id.
router.get('/:projectId/weekly-plans/current/video', auth, validateProjectAccess(), getWeeklyVideo);
router.post('/:projectId/weekly-plans/current/video', auth, videoLimiter, validateProjectAccess(), createWeeklyVideo);
router.get('/:projectId/weekly-plans/:planId', auth, validateProjectAccess(), getPlan);
router.get('/:projectId/weekly-tasks/:taskId', auth, validateProjectAccess(), getTask);
router.post('/:projectId/weekly-tasks/:taskId/preview', auth, writeLimiter, validateProjectAccess(), previewTask);
router.post('/:projectId/weekly-tasks/:taskId/approve', auth, writeLimiter, validateProjectAccess(), approveTask);
router.post('/:projectId/weekly-tasks/:taskId/apply', auth, writeLimiter, validateProjectAccess(), applyTask);
router.post('/:projectId/weekly-tasks/:taskId/undo', auth, writeLimiter, validateProjectAccess(), undoTask);
router.post('/:projectId/weekly-tasks/:taskId/mark-done', auth, writeLimiter, validateProjectAccess(), markTaskDone);
router.post('/:projectId/weekly-tasks/:taskId/unmark', auth, writeLimiter, validateProjectAccess(), unmarkTask);
router.post('/:projectId/weekly-tasks/:taskId/skip', auth, writeLimiter, validateProjectAccess(), skipTask);
router.post('/:projectId/weekly-tasks/:taskId/snooze', auth, writeLimiter, validateProjectAccess(), snoozeTask);
router.post('/:projectId/weekly-tasks/:taskId/agent', auth, writeLimiter, validateProjectAccess(), agentHandoff);
router.get('/:projectId/weekly-settings', auth, validateProjectAccess(), getSettings);
router.put('/:projectId/weekly-settings', auth, writeLimiter, validateProjectAccess(), putSettings);

export default router;
