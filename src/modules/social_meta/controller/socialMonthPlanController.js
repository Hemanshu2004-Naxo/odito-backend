import { getMonthPlanState, previewMonthPlanRequest, startMonthPlan, updateMonthPlanRow, approveMonthPlan, updateCalendarSettings } from '../service/calendar/v5/monthPlanService.js';
import { startWritingPosts, regenerateV5Post } from '../service/calendar/v5/postDetailService.js';
import { ResponseUtil } from '../../../utils/ResponseUtil.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * Calendar v5 month plan - HTTP only. Every route runs behind auth + validateProjectAccess() (req.projectId / req.userId).
 * With SOCIAL_AI_CALENDAR_V5 off, GET answers { enabled: false } and every other route answers 404 FEATURE_DISABLED.
 * Responses never carry a prompt, a provider message or a key.
 */

const ERROR_STATUS = {
  FEATURE_DISABLED: 404,
  NOT_FOUND: 404,
  NO_STRATEGY: 422,
  AI_UNAVAILABLE: 503,
  CONFLICT: 409,
  NOT_EDITABLE: 409,
  PLAN_INCOMPLETE: 422,
  PLAN_NOT_APPROVED: 409,
  INVALID_PLAN: 422,
  CALENDAR_BUSY: 409,
  CALENDAR_ARCHIVED: 409,
  NOT_V5: 409,
  FORMAT_NOT_SUPPORTED: 422,
  ITEM_LOCKED: 409,
  ITEM_CONFLICT: 409,
  POST_APPROVED: 409,
  EDITED_FIELDS: 409,
  NO_MONTH_PLAN: 422,
  AI_BAD_OUTPUT: 502,
  AI_BUSY: 503,
  AI_TIMEOUT: 504,
  AI_UNREACHABLE: 503,
  QUOTA_EXCEEDED: 429,
};

const send = (res, result, okStatus, pick) => {
  if (!result.success) {
    const status = ERROR_STATUS[result.error.code] || 400;
    const { code, message, ...extra } = result.error;
    return res.status(status).json(ResponseUtil.error(message, status, { code, ...extra }));
  }
  return res.status(okStatus).json(ResponseUtil.success(pick(result)));
};

const wrap = (label, fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (error) {
    LoggerUtil.error(`[SOCIAL_MONTH_PLAN] ${label}`, { message: error.message }, { projectId: req.projectId });
    return res.status(500).json(ResponseUtil.error('The month plan request failed', 500, { code: 'SOCIAL_MONTH_PLAN_FAILED' }));
  }
};

export const getMonthPlanHandler = wrap('load failed', async (req, res) => send(res, await getMonthPlanState(req.projectId), 200, (r) => r.state));
export const previewMonthPlanHandler = wrap('preview failed', async (req, res) => send(res, await previewMonthPlanRequest(req.projectId, req.body), 200, (r) => r.preview));
export const startMonthPlanHandler = wrap('start failed', async (req, res) => send(res, await startMonthPlan(req.projectId, req.userId, req.body), 202, (r) => ({ alreadyRunning: r.alreadyRunning, plan: r.plan })));
export const updateMonthPlanRowHandler = wrap('row edit failed', async (req, res) => send(res, await updateMonthPlanRow(req.projectId, req.userId, req.params.planId, req.params.slot, req.body), 200, (r) => r.plan));
export const approveMonthPlanHandler = wrap('approve failed', async (req, res) => send(res, await approveMonthPlan(req.projectId, req.userId, req.params.planId), 200, (r) => r.plan));
export const updateCalendarSettingsHandler = wrap('settings failed', async (req, res) => send(res, await updateCalendarSettings(req.projectId, req.userId, req.body), 200, (r) => r.settings));

// stage C: write every post of an approved plan (202: it runs in the background), and rewrite ONE post
export const writePostsHandler = wrap('write posts failed', async (req, res) => send(res, await startWritingPosts(req.projectId, req.userId, req.params.planId), 202, (r) => ({ started: r.started, alreadyStarted: r.alreadyStarted, posts: r.posts })));
export const regeneratePostHandler = wrap('post rewrite failed', async (req, res) => send(res, await regenerateV5Post(req.projectId, req.userId, req.params.itemId, req.body), 200, (r) => ({ item: r.item, unchanged: !!r.unchanged, warnings: r.warnings || [] })));

export default { writePostsHandler, regeneratePostHandler, getMonthPlanHandler, previewMonthPlanHandler, startMonthPlanHandler, updateMonthPlanRowHandler, approveMonthPlanHandler, updateCalendarSettingsHandler };
