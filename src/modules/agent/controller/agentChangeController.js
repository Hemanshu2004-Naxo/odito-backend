/**
 * HTTP layer for AI SEO agent changes. Every handler runs after `auth` and `validateProjectAccess()` and uses ONLY
 * req.projectId (the ownership-checked project) and req.user (the signed-in user). Request bodies are never read: there is
 * no "approved", "status" or value a client can send to influence a change. Responses are built from an explicit field
 * list, so nothing internal (lease, openKey) and no connection or credential can ever be included.
 */
import mongoose from 'mongoose';
import AgentChange, { CHANGE_STATUSES, CHANGE_TOOLS } from '../model/AgentChange.js';
import { recheckAfterChange } from '../../external_integration/service/pluginFixRecheck.js';
import { getChangeService, ChangeError } from '../service/changeService.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const MAX_LIMIT = 50;

const id = (v) => (v == null ? null : String(v));
const err = (e) => (e && (e.code || e.message) ? { code: e.code ?? null, message: e.message ?? null } : null);

/** The only shape a change ever leaves the API in. */
export function toPublicChange(c) {
  if (!c) return null;
  return {
    id: id(c._id),
    projectId: id(c.projectId),
    runId: id(c.runId),
    tool: c.tool,
    target: { type: c.target?.type, id: c.target?.id, url: c.target?.url, field: c.target?.field, file: c.target?.file ?? null },
    before: c.before ?? null,
    after: c.after ?? null,
    afterObserved: c.afterObserved ?? null,
    status: c.status,
    fingerprint: c.fingerprint,
    proposedBy: { kind: c.proposedBy?.kind ?? null, model: c.proposedBy?.model ?? null, runId: id(c.proposedBy?.runId) },
    expiresAt: c.expiresAt ?? null,
    reason: c.reason ?? null,
    review: { humanRequired: c.review?.humanRequired === true, note: c.review?.note ?? null },
    approval: {
      userId: id(c.approval?.userId), at: c.approval?.at ?? null, expiresAt: c.approval?.expiresAt ?? null, usedAt: c.approval?.usedAt ?? null,
    },
    rejectedBy: id(c.rejectedBy),
    rejectedAt: c.rejectedAt ?? null,
    executedBy: id(c.executedBy),
    executedAt: c.executedAt ?? null,
    writeMode: c.writeMode ?? null,
    verification: { ok: c.verification?.ok ?? null, at: c.verification?.at ?? null, observed: c.verification?.observed ?? null, live: c.verification?.live ?? null },
    rollback: {
      by: id(c.rollback?.by), at: c.rollback?.at ?? null, ok: c.rollback?.ok ?? null,
      restoredValue: c.rollback?.restoredValue ?? null, live: c.rollback?.live ?? null, error: err(c.rollback?.error),
    },
    reapply: { by: id(c.reapply?.by), at: c.reapply?.at ?? null, count: c.reapply?.count ?? 0, error: err(c.reapply?.error) },
    error: err(c.error),
    bridgeVersion: c.bridgeVersion ?? null,
    history: (c.history || []).map((h) => ({ status: h.status, at: h.at, by: id(h.by), code: h.code ?? null })),
    createdAt: c.createdAt ?? null,
    updatedAt: c.updatedAt ?? null,
  };
}

function sendError(res, error, where) {
  if (error instanceof ChangeError) {
    return res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  }
  LoggerUtil.error(`agent change ${where} failed`, { name: error?.name, code: error?.code });
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' });
}

const userIdOf = (req) => req.user?._id || req.user?.id || null;

/** GET /api/projects/:projectId/agent/changes?status=&tool=&page=&limit= */
export async function listChanges(req, res) {
  try {
    const { status, tool } = req.query;
    if (status !== undefined && (typeof status !== 'string' || !CHANGE_STATUSES.includes(status))) {
      return res.status(400).json({ success: false, code: 'INVALID_FILTER', message: `status must be one of: ${CHANGE_STATUSES.join(', ')}` });
    }
    if (tool !== undefined && (typeof tool !== 'string' || !CHANGE_TOOLS.includes(tool))) {
      return res.status(400).json({ success: false, code: 'INVALID_FILTER', message: `tool must be one of: ${CHANGE_TOOLS.join(', ')}` });
    }
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const filter = { projectId: req.projectId, ...(status ? { status } : {}), ...(tool ? { tool } : {}) };
    const [items, total] = await Promise.all([
      AgentChange.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit),
      AgentChange.countDocuments(filter),
    ]);
    return res.status(200).json({ success: true, data: { items: items.map(toPublicChange), page, limit, total } });
  } catch (error) {
    return sendError(res, error, 'list');
  }
}

/**
 * GET /api/projects/:projectId/agent/changes/counts -> { total, byStatus: { [status]: n } } (every status, 0 when none).
 * ONE $group aggregation; replaces one `listChanges?status=X&limit=1` call per status (each a find + a count).
 */
export async function countChanges(req, res) {
  try {
    const rows = await AgentChange.aggregate([
      { $match: { projectId: new mongoose.Types.ObjectId(String(req.projectId)) } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]);
    const byStatus = Object.fromEntries(CHANGE_STATUSES.map((s) => [s, 0]));
    let total = 0;
    for (const r of rows) { total += r.n; if (r._id in byStatus) byStatus[r._id] = r.n; }
    return res.status(200).json({ success: true, data: { total, byStatus } });
  } catch (error) {
    return sendError(res, error, 'count');
  }
}

/** GET /api/projects/:projectId/agent/changes/:changeId */
export async function getChange(req, res) {
  try {
    const { changeId } = req.params;
    const change = mongoose.isValidObjectId(changeId) ? await AgentChange.findOne({ _id: changeId, projectId: req.projectId }) : null;
    if (!change) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Change not found.' });
    return res.status(200).json({ success: true, data: toPublicChange(change) });
  } catch (error) {
    return sendError(res, error, 'get');
  }
}

/**
 * POST .../approve: records the approval, then executes it in the same request (one click = approve + apply).
 * The approval is stored and used up before anything is written, so it can never be replayed. The response is the
 * change in its final status (verified / executed / failed / apply_uncertain, with `error` explaining a failure).
 */
export async function approveChange(req, res) {
  const service = getChangeService();
  const args = { projectId: req.projectId, changeId: req.params.changeId, userId: userIdOf(req) };
  try {
    await service.approve(args);
  } catch (error) {
    return sendError(res, error, 'approve');
  }
  try {
    const change = await service.execute(args);
    // A fix started from WordPress: check the page again in the background so its issue clears. Any other change: does nothing.
    recheckAfterChange(change);
    return res.status(200).json({ success: true, data: toPublicChange(change) });
  } catch (error) {
    // Approved, but execution could not start (e.g. it expired in between). The stored change says what state it is in.
    return sendError(res, error, 'execute');
  }
}

/** POST .../reject */
export async function rejectChange(req, res) {
  try {
    const change = await getChangeService().reject({ projectId: req.projectId, changeId: req.params.changeId, userId: userIdOf(req) });
    return res.status(200).json({ success: true, data: toPublicChange(change) });
  } catch (error) {
    return sendError(res, error, 'reject');
  }
}

/** POST .../undo: rolled_back, or rollback_conflict when the value was edited since (nothing is overwritten). */
export async function undoChange(req, res) {
  try {
    const change = await getChangeService().undo({ projectId: req.projectId, changeId: req.params.changeId, userId: userIdOf(req) });
    return res.status(200).json({ success: true, data: toPublicChange(change) });
  } catch (error) {
    return sendError(res, error, 'undo');
  }
}

/**
 * POST .../reapply: puts an undone change back. verified / executed / apply_uncertain, or still rolled_back with
 * reapply.error when nothing was written (e.g. REAPPLY_CONFLICT: the page was edited after the undo).
 */
export async function reapplyChange(req, res) {
  try {
    const change = await getChangeService().reapply({ projectId: req.projectId, changeId: req.params.changeId, userId: userIdOf(req) });
    return res.status(200).json({ success: true, data: toPublicChange(change) });
  } catch (error) {
    return sendError(res, error, 'reapply');
  }
}

export default { listChanges, countChanges, getChange, approveChange, rejectChange, undoChange, reapplyChange, toPublicChange };
