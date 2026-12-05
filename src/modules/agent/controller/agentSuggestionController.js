/**
 * HTTP layer for agent suggestions (service/suggestionService.js). Like agentChangeController: every handler runs after
 * `auth` and `validateProjectAccess()` and uses ONLY req.projectId / req.project / req.user. The only body field read is
 * `index` (which of the shown candidates the owner picked); the value itself always comes from the stored suggestion.
 */
import { getSuggestionService, toPublicSuggestion, SuggestionError } from '../service/suggestionService.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

function sendError(res, error, where) {
  if (error instanceof SuggestionError) return res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  LoggerUtil.error(`agent suggestion ${where} failed`, { name: error?.name, code: error?.code });
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' });
}
const userIdOf = (req) => req.user?._id || req.user?.id || null;

/** GET /api/projects/:projectId/agent/runs/:runId/suggestions */
export async function listRunSuggestions(req, res) {
  try {
    const items = await getSuggestionService().listForRun({ projectId: req.projectId, runId: req.params.runId });
    return res.status(200).json({ success: true, data: { items: items.map(toPublicSuggestion) } });
  } catch (error) {
    return sendError(res, error, 'list');
  }
}

/** POST .../agent/suggestions/:suggestionId/dislike: a new candidate (up to 3), then the owner picks one. */
export async function dislikeSuggestion(req, res) {
  try {
    const s = await getSuggestionService().dislike({ projectId: req.projectId, suggestionId: req.params.suggestionId, userId: userIdOf(req) });
    return res.status(200).json({ success: true, data: toPublicSuggestion(s) });
  } catch (error) {
    return sendError(res, error, 'dislike');
  }
}

/** POST .../agent/suggestions/:suggestionId/choose { index? }: to the change log for approval (or copy-only). */
export async function chooseSuggestion(req, res) {
  try {
    const raw = req.body?.index;
    const index = raw === undefined || raw === null ? undefined : Number(raw);
    if (index !== undefined && !Number.isInteger(index)) return res.status(400).json({ success: false, code: 'INVALID_CHOICE', message: 'Choose one of the suggestions shown.' });
    const s = await getSuggestionService().choose({ projectId: req.projectId, suggestionId: req.params.suggestionId, index, project: req.project, user: req.user });
    return res.status(200).json({ success: true, data: toPublicSuggestion(s) });
  } catch (error) {
    return sendError(res, error, 'choose');
  }
}

export default { listRunSuggestions, dislikeSuggestion, chooseSuggestion };
