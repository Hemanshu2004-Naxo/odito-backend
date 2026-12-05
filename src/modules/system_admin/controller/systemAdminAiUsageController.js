import * as aiUsageService from '../service/systemAdminAiUsageService.js';
import { AiUsageInputError } from '../service/systemAdminAiUsageService.js';
import { ResponseUtil } from '../../../utils/ResponseUtil.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/* ─────────────────────────── AI Usage ─────────────────────────── */

const handle = (label, fn) => async (req, res) => {
  try {
    const result = await fn(req);
    if (result === null) return res.status(404).json(ResponseUtil.error('Run not found', 404));
    return res.status(200).json(ResponseUtil.success(result));
  } catch (error) {
    if (error instanceof AiUsageInputError) return res.status(400).json(ResponseUtil.error(error.message, 400));
    LoggerUtil.error(`Error loading System Admin AI usage ${label}`, error, { adminId: req.user?._id });
    return res.status(500).json(ResponseUtil.error(`Failed to load AI usage ${label}`, 500));
  }
};

const getAiUsageSummary = handle('summary', (req) => aiUsageService.getSummary(req.query));
const listAiUsageUsers = handle('users', (req) => aiUsageService.listUsers(req.query));
const listAiUsageRuns = handle('runs', (req) => aiUsageService.listRuns(req.query));
const getAiUsageRunDetail = handle('run', (req) => aiUsageService.getRunDetail(req.params.runId));
const listAiUsageCalls = handle('calls', (req) => aiUsageService.listCalls(req.query));
const getAiUsageFilters = handle('filters', (req) => aiUsageService.getFilterOptions(req.query));

export { getAiUsageSummary, listAiUsageUsers, listAiUsageRuns, getAiUsageRunDetail, listAiUsageCalls, getAiUsageFilters };
