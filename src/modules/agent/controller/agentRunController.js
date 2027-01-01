/**
 * HTTP layer for AI SEO agent runs. Every handler runs after `auth` and `validateProjectAccess()` and uses ONLY
 * req.projectId (the ownership-checked project) and req.user (the signed-in user). From the body only `kind`, `text`,
 * `maxProposals` and `conversationId` (a chat of THIS project, checked by the runner) are read on start: model, limits,
 * runId, projectId, status and anything else are ignored.
 *
 * Chats: a chat is the runs sharing one conversationId (the first run's _id). GET /agent/conversations lists chats,
 * newest activity first; GET /agent/conversations/:id returns one chat's runs oldest first, and accepts the id of ANY
 * run in it (so older `?run=<id>` links still open the right chat).
 * Responses are built from explicit field lists (no lease, no internal ids beyond the run's own, no prompts).
 */
import mongoose from 'mongoose';
import AgentRun from '../model/AgentRun.js';
import AgentRunStep from '../model/AgentRunStep.js';
import AgentChange from '../model/AgentChange.js';
import { getAgentRunner, AgentRunError, conversationFilter } from '../service/agentRunner.js';
import { toPublicChange } from './agentChangeController.js';
import { SITE_FOCUSES } from '../costControls.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const MAX_LIMIT = 50;
const id = (v) => (v == null ? null : String(v));

export function toPublicRun(r) {
  if (!r) return null;
  const c = r.counters || {};
  return {
    id: id(r._id),
    projectId: id(r.projectId),
    conversationId: id(r.conversationId ?? r._id),
    weeklyTaskId: id(r.weeklyTaskId ?? null),
    origin: r.origin?.source ? { source: r.origin.source, installationId: id(r.origin.installationId), wpUser: r.origin.wpUser ? { id: r.origin.wpUser.id ?? null, name: r.origin.wpUser.name ?? null } : null, issueCode: r.origin.issueCode ?? null, pageUrl: r.origin.pageUrl ?? null } : null,
    authorFix: r.authorFix?.pages?.length || r.authorFix?.checkId ? { issueCode: r.authorFix.issueCode, checkId: id(r.authorFix.checkId), pages: (r.authorFix.pages || []).map((p) => ({ url: p.url, taskId: id(p.taskId) })) } : null,
    task: { kind: r.task?.kind ?? null, text: r.task?.text ?? null, maxProposals: r.task?.maxProposals ?? null },
    status: r.status,
    stopReason: r.stopReason ?? null,
    model: r.model ?? null,
    taskType: r.taskType ?? null,
    // What the run was for (cost plan): its focus, whether it was one item of a step-by-step task, and its scope (site-wide fixes).
    focus: r.costPlan?.focus ?? null,
    oneItem: r.costPlan?.oneItem === true,
    scope: SITE_FOCUSES.has(r.costPlan?.focus) ? 'site' : 'page',
    promptVersion: r.promptVersion ?? null,
    limits: r.limits ?? null,
    counters: {
      steps: c.steps || 0, toolCalls: c.toolCalls || 0, inputTokens: c.inputTokens || 0, outputTokens: c.outputTokens || 0,
      cacheReadTokens: c.cacheReadTokens || 0, cacheWriteTokens: c.cacheWriteTokens || 0, suggestions: c.suggestions || 0,
    },
    costEstimate: { usd: r.costEstimate?.usd ?? 0, pricingKnown: r.costEstimate?.pricingKnown !== false },
    finalSummary: r.finalSummary ?? null,
    proposalIds: (r.proposalIds || []).map(id),
    draftIds: (r.draftIds || []).map(id),
    error: r.error?.code ? { code: r.error.code, message: r.error.message ?? null } : null,
    cancelRequested: r.cancelRequested === true,
    startedAt: r.startedAt ?? null,
    finishedAt: r.finishedAt ?? null,
    createdAt: r.createdAt ?? null,
    updatedAt: r.updatedAt ?? null,
  };
}

export function toPublicStep(s) {
  return {
    index: s.index, turn: s.turn ?? null, role: s.role, type: s.type,
    toolName: s.toolName ?? null, toolInput: s.toolInput ?? null, resultCode: s.resultCode ?? null, isError: s.isError === true,
    contentPreview: s.contentPreview ?? null, tokens: s.tokens ?? null, durationMs: s.durationMs ?? null, createdAt: s.createdAt ?? null,
  };
}

const sendError = (res, error) => {
  if (error instanceof AgentRunError) {
    return res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) });
  }
  LoggerUtil.error('agent_run_route_failed', { message: error?.message });
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong.' });
};

export async function startRunHandler(req, res) {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const runner = await getAgentRunner();
    const { runId, run } = await runner.startRun({
      projectId: req.projectId,
      userId: String(req.user._id || req.user.id),
      planId: req.user?.subscription?.plan ?? null,
      task: { kind: body.kind, text: typeof body.text === 'string' ? body.text : undefined, maxProposals: body.maxProposals },
      conversationId: body.conversationId ?? null,
    });
    return res.status(202).json({ success: true, data: { runId, run: toPublicRun(run.toObject ? run.toObject() : run) } });
  } catch (error) { return sendError(res, error); }
}

export async function listRunsHandler(req, res) {
  try {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), MAX_LIMIT);
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const filter = { projectId: new mongoose.Types.ObjectId(String(req.projectId)) };
    const [rows, total] = await Promise.all([
      AgentRun.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AgentRun.countDocuments(filter),
    ]);
    return res.json({ success: true, data: { runs: rows.map(toPublicRun), page, limit, total } });
  } catch (error) { return sendError(res, error); }
}

export async function getRunHandler(req, res) {
  try {
    const { runId } = req.params;
    if (!mongoose.isValidObjectId(runId)) return res.status(404).json({ success: false, code: 'RUN_NOT_FOUND', message: 'Run not found.' });
    const projectId = new mongoose.Types.ObjectId(String(req.projectId));
    const run = await AgentRun.findOne({ _id: runId, projectId }).lean();
    if (!run) return res.status(404).json({ success: false, code: 'RUN_NOT_FOUND', message: 'Run not found.' });
    const [steps, changes] = await Promise.all([
      AgentRunStep.find({ runId: run._id, projectId }).sort({ index: 1 }).limit(500).lean(),
      run.proposalIds?.length ? AgentChange.find({ _id: { $in: run.proposalIds }, projectId }).lean() : [],
    ]);
    return res.json({ success: true, data: { run: toPublicRun(run), steps: steps.map(toPublicStep), proposals: changes.map(toPublicChange) } });
  } catch (error) { return sendError(res, error); }
}

const RUN_LIST_FIELDS = '-lease -finalSummary';

/** GET /agent/conversations — one item per chat: its first run (the title), its latest run (the status), run count. */
export async function listConversationsHandler(req, res) {
  try {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), MAX_LIMIT);
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const projectId = new mongoose.Types.ObjectId(String(req.projectId));
    const [out] = await AgentRun.aggregate([
      { $match: { projectId } },
      { $project: { lease: 0, finalSummary: 0, limits: 0 } },
      { $addFields: { chat: { $ifNull: ['$conversationId', '$_id'] } } },
      { $sort: { createdAt: 1, _id: 1 } },
      { $group: { _id: '$chat', first: { $first: '$$ROOT' }, latest: { $last: '$$ROOT' }, runCount: { $sum: 1 }, runIds: { $push: '$_id' }, lastAt: { $max: '$createdAt' } } },
      { $sort: { lastAt: -1, _id: -1 } },
      { $facet: { items: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: 'n' }] } },
    ]).allowDiskUse(true);
    const conversations = (out?.items || []).map((c) => ({
      id: id(c._id),
      task: toPublicRun(c.first).task,
      runCount: c.runCount,
      runIds: (c.runIds || []).map(id),
      createdAt: c.first.createdAt ?? null,
      updatedAt: c.lastAt ?? null,
      latestRun: toPublicRun(c.latest),
    }));
    return res.json({ success: true, data: { conversations, page, limit, total: out?.total?.[0]?.n || 0 } });
  } catch (error) { return sendError(res, error); }
}

/** The full id of this project's newest chat whose id ends in `key` (the 6 characters in a readable chat address), or null. */
async function chatIdByKey(projectId, key) {
  const run = await AgentRun.findOne({
    projectId,
    $expr: { $eq: [{ $substrCP: [{ $toString: { $ifNull: ['$conversationId', '$_id'] } }, 18, 6] }, key.toLowerCase()] },
  }).sort({ createdAt: -1 }).select('conversationId').lean();
  return run ? String(run.conversationId ?? run._id) : null;
}

/** GET /agent/conversations/:id — `:id` is a run / chat id or the chat's 6-character key. The chat's runs, oldest first (each run's steps/proposals come from GET /runs/:id). */
export async function getConversationHandler(req, res) {
  try {
    const notFound = () => res.status(404).json({ success: false, code: 'CONVERSATION_NOT_FOUND', message: 'Chat not found.' });
    let key = String(req.params.conversationId);
    const projectId = new mongoose.Types.ObjectId(String(req.projectId));
    if (/^[0-9a-f]{6}$/i.test(key)) key = (await chatIdByKey(projectId, key)) || '';
    if (!/^[0-9a-f]{24}$/i.test(key)) return notFound();
    const oidKey = new mongoose.Types.ObjectId(key);
    const any = await AgentRun.findOne({ projectId, $or: [{ _id: oidKey }, { conversationId: oidKey }] }).select('conversationId').lean();
    if (!any) return notFound();
    const chatId = String(any.conversationId ?? any._id);
    const runs = await AgentRun.find(conversationFilter(projectId, chatId)).select(RUN_LIST_FIELDS).sort({ createdAt: 1, _id: 1 }).limit(100).lean();
    return res.json({ success: true, data: { conversation: { id: chatId, runCount: runs.length }, runs: runs.map(toPublicRun) } });
  } catch (error) { return sendError(res, error); }
}

export async function cancelRunHandler(req, res) {
  try {
    const runner = await getAgentRunner();
    const out = await runner.cancel({ projectId: req.projectId, runId: req.params.runId });
    if (!out) return res.status(404).json({ success: false, code: 'RUN_NOT_FOUND', message: 'Run not found.' });
    return res.json({ success: true, data: { outcome: out.outcome, run: toPublicRun(out.run) } });
  } catch (error) { return sendError(res, error); }
}

export default { startRunHandler, listRunsHandler, getRunHandler, cancelRunHandler, listConversationsHandler, getConversationHandler, toPublicRun, toPublicStep };
