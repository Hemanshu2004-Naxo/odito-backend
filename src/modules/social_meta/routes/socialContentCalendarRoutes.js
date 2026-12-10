import express from 'express';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { listCalendarVersionsHandler, getCalendarVersionHandler, restoreCalendarVersionHandler, getContentCalendarHandler, getContentCalendarStatusHandler, generateContentCalendarHandler, previewContentCalendarHandler, resumeContentCalendarHandler, cancelContentCalendarHandler } from '../controller/socialContentCalendarController.js';
import {
  getOptionsHandler, getItemHandler, updateItemHandler, createItemHandler, approveItemHandler, revokeApprovalHandler, regenerateItemHandler, upgradeDirectionHandler, generateItemContentHandler,
  getItemApprovalHandler, removeItemHandler, restoreItemHandler, bulkApprovePreviewHandler, bulkApproveHandler, bulkDesignPreviewHandler, bulkDesignHandler, bulkDesignStatusHandler,
} from '../controller/socialContentCalendarItemController.js';
import { getMonthPlanHandler, previewMonthPlanHandler, startMonthPlanHandler, updateMonthPlanRowHandler, approveMonthPlanHandler, updateCalendarSettingsHandler, writePostsHandler, regeneratePostHandler } from '../controller/socialMonthPlanController.js';
import { socialAICalendarGenerateRateLimiter, socialAICalendarItemAIRateLimiter, socialAIDesignGenerateRateLimiter } from '../middleware/socialAIStrategyRateLimiter.js';

const router = express.Router();

// GET  /api/social/content-calendar?projectId=            current calendar + items + latest attempt + staleness
// GET  /api/social/content-calendar/status?projectId=     generation status only (polling)
// POST /api/social/content-calendar/generate {projectId, startDate, months (1-6), postsPerWeek, platforms, distributionMode}
//                                                         plan a calendar from the current strategy; 202. (A legacy {startDate, endDate} is still accepted.)
// POST /api/social/content-calendar/preview  {projectId, startDate, months, postsPerWeek, ...}
//                                                         the exact end date and post count for those choices; no AI, no write
// Order everywhere: auth -> project access -> (AI calls only) rate limit, so an unauthorised call never consumes a user's budget.
router.get('/', auth, validateProjectAccess(), getContentCalendarHandler);
router.get('/status', auth, validateProjectAccess(), getContentCalendarStatusHandler);
router.post('/generate', auth, validateProjectAccess(), socialAICalendarGenerateRateLimiter, generateContentCalendarHandler);
router.post('/preview', auth, validateProjectAccess(), previewContentCalendarHandler);
// POST /resume  continue an unfinished (partial) calendar from the posts already saved (202)   POST /cancel  stop an unfinished calendar and discard what it saved
router.post('/resume', auth, validateProjectAccess(), socialAICalendarGenerateRateLimiter, resumeContentCalendarHandler);
router.post('/cancel', auth, validateProjectAccess(), cancelContentCalendarHandler);
// History: every version that can be opened (the current calendar and its archived predecessors), one version's posts (read-only), and restore.
// The calendar id parameter is deliberately NOT called `id` / `projectId` (validateProjectAccess() would read those as the project).
router.get('/history', auth, validateProjectAccess(), listCalendarVersionsHandler);
router.get('/history/:calendarId', auth, validateProjectAccess(), getCalendarVersionHandler);
router.post('/restore', auth, validateProjectAccess(), restoreCalendarVersionHandler);

// The per-item workspace. The item id parameter is deliberately NOT called `id` / `projectId`: validateProjectAccess() would
// read those as the project. A calendar as a whole is still regenerated, not hand-edited; individual items are edited here.
router.get('/options', auth, validateProjectAccess(), getOptionsHandler);
router.post('/items', auth, validateProjectAccess(), createItemHandler);
router.get('/items/:itemId', auth, validateProjectAccess(), getItemHandler);
router.patch('/items/:itemId', auth, validateProjectAccess(), updateItemHandler);
router.post('/items/:itemId/approve', auth, validateProjectAccess(), approveItemHandler);
router.post('/items/:itemId/revoke-approval', auth, validateProjectAccess(), revokeApprovalHandler);
router.get('/items/:itemId/approval', auth, validateProjectAccess(), getItemApprovalHandler);
router.post('/items/:itemId/remove', auth, validateProjectAccess(), removeItemHandler);
router.post('/items/:itemId/restore', auth, validateProjectAccess(), restoreItemHandler);
router.post('/items/:itemId/regenerate', auth, validateProjectAccess(), socialAICalendarItemAIRateLimiter, regenerateItemHandler);
router.post('/items/:itemId/upgrade-direction', auth, validateProjectAccess(), socialAICalendarItemAIRateLimiter, upgradeDirectionHandler);
// Bulk actions: built from the single-post operations (approval and design stay separate actions)
router.post('/bulk/approve/preview', auth, validateProjectAccess(), bulkApprovePreviewHandler);
router.post('/bulk/approve', auth, validateProjectAccess(), bulkApproveHandler);
router.post('/bulk/design/preview', auth, validateProjectAccess(), bulkDesignPreviewHandler);
router.post('/bulk/design', auth, validateProjectAccess(), socialAIDesignGenerateRateLimiter, bulkDesignHandler);
router.get('/bulk/design/status', auth, validateProjectAccess(), bulkDesignStatusHandler);
router.post('/items/:itemId/generate-content', auth, validateProjectAccess(), socialAICalendarItemAIRateLimiter, generateItemContentHandler);

// Calendar v5 month plan (behind SOCIAL_AI_CALENDAR_V5: GET says { enabled: false } and the rest answer 404 when it is off).
// The plan id parameter is deliberately NOT called `id` / `projectId` (validateProjectAccess() would read those as the project).
router.get('/v5/month-plan', auth, validateProjectAccess(), getMonthPlanHandler);
router.post('/v5/month-plan/preview', auth, validateProjectAccess(), previewMonthPlanHandler);
router.post('/v5/month-plan', auth, validateProjectAccess(), socialAICalendarGenerateRateLimiter, startMonthPlanHandler);
router.patch('/v5/month-plan/:planId/rows/:slot', auth, validateProjectAccess(), updateMonthPlanRowHandler);
router.post('/v5/month-plan/:planId/approve', auth, validateProjectAccess(), approveMonthPlanHandler);
router.put('/v5/settings', auth, validateProjectAccess(), updateCalendarSettingsHandler);
router.post('/v5/month-plan/:planId/write-posts', auth, validateProjectAccess(), socialAICalendarGenerateRateLimiter, writePostsHandler);
router.post('/v5/items/:itemId/regenerate', auth, validateProjectAccess(), socialAICalendarGenerateRateLimiter, regeneratePostHandler);

export default router;
