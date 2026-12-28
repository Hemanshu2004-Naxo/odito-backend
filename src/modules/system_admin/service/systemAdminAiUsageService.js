/**
 * System Admin "AI Usage": read-only aggregations over the central Claude + DataForSEO usage log (`llm_calls`, written by
 * src/services/ai/llm.js) joined with agent_runs, users and seoprojects.
 *
 * Every endpoint takes a date range: default the last 7 days, at most 90 days. A date-only `to` (YYYY-MM-DD) means the
 * whole of that UTC day. Invalid input throws an AiUsageInputError (the controller answers 400).
 */
import mongoose from 'mongoose';
import { escapeRegex as escapeRx } from '../../../utils/regexSearch.js';

export const MAX_RANGE_DAYS = 90;
export const DEFAULT_RANGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const CALLS = 'llm_calls';

export class AiUsageInputError extends Error {
  constructor(message) { super(message); this.name = 'AiUsageInputError'; }
}

const db = () => mongoose.connection.db;
const isId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const oid = (v) => new mongoose.Types.ObjectId(v);

function parseDate(value, name, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const d = new Date(dateOnly ? `${s}T00:00:00.000Z` : s);
  if (Number.isNaN(d.getTime())) throw new AiUsageInputError(`"${name}" is not a valid date`);
  return dateOnly && endOfDay ? new Date(d.getTime() + DAY_MS - 1) : d;
}

/** @returns {{ from: Date, to: Date }} */
export function parseRange({ from, to } = {}, now = new Date()) {
  const toDate = parseDate(to, 'to', { endOfDay: true }) || now;
  const fromDate = parseDate(from, 'from') || new Date(toDate.getTime() - DEFAULT_RANGE_DAYS * DAY_MS);
  if (fromDate > toDate) throw new AiUsageInputError('"from" must be before "to"');
  if (toDate.getTime() - fromDate.getTime() > MAX_RANGE_DAYS * DAY_MS) throw new AiUsageInputError(`The date range can be at most ${MAX_RANGE_DAYS} days`);
  return { from: fromDate, to: toDate };
}

export function parsePage({ page, limit } = {}, maxLimit = 100, defLimit = 20) {
  const p = page === undefined ? 1 : Number(page);
  const l = limit === undefined ? defLimit : Number(limit);
  if (!Number.isInteger(p) || p < 1 || p > 100000) throw new AiUsageInputError('"page" must be a positive whole number');
  if (!Number.isInteger(l) || l < 1 || l > maxLimit) throw new AiUsageInputError(`"limit" must be between 1 and ${maxLimit}`);
  return { page: p, limit: l, skip: (p - 1) * l };
}

function optionalId(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (!isId(String(value))) throw new AiUsageInputError(`"${name}" is not a valid id`);
  return oid(String(value));
}

const tokensExpr = { $add: ['$usage.input_tokens', '$usage.output_tokens', '$usage.cache_read_input_tokens', '$usage.cache_creation_input_tokens'] };
const costExpr = { $ifNull: ['$costUsd', 0] };
// DataForSEO rows: purpose dataforseo:<endpoint>, model null (src/services/ai/llm.js logDataForSeoCall)
const isDfsExpr = { $eq: [{ $substrCP: [{ $ifNull: ['$purpose', ''] }, 0, 11] }, 'dataforseo:'] };
const dfsCostExpr = { $cond: [isDfsExpr, costExpr, 0] };
const aiCostExpr = { $cond: [isDfsExpr, 0, costExpr] };
const pagination = (page, limit, total) => ({ page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });

/* ─────────────────────────── filters ─────────────────────────── */

export const CALL_TYPES = ['all', 'ai', 'dataforseo'];
const CALL_STATUSES = ['all', 'ok', 'error'];

/**
 * The row filter shared by summary, users and calls: date range plus
 *   type    all | ai (Claude) | dataforseo
 *   userId  a user id, or "none" (background calls nobody could be charged for)
 *   projectId, model (exact; "dataforseo" = DataForSEO rows), purpose (exact, e.g. dataforseo:backlinks/summary/live), status ok | error
 * `skipUser` leaves the user out (the users table lists users, so it is not narrowed to one).
 */
export function buildCallsMatch(query = {}, { skipUser = false } = {}) {
  const { from, to } = parseRange(query);
  const and = [{ createdAt: { $gte: from, $lte: to } }];
  const type = query.type === undefined || query.type === '' ? 'all' : String(query.type);
  if (!CALL_TYPES.includes(type)) throw new AiUsageInputError(`"type" must be one of ${CALL_TYPES.join(', ')}`);
  if (type === 'dataforseo') and.push({ purpose: /^dataforseo:/ });
  if (type === 'ai') and.push({ purpose: { $not: /^dataforseo:/ } });
  if (!skipUser && query.userId !== undefined && query.userId !== '') {
    and.push({ userId: query.userId === 'none' ? null : optionalId(query.userId, 'userId') });
  }
  const projectId = optionalId(query.projectId, 'projectId');
  if (projectId) and.push({ projectId });
  if (typeof query.model === 'string' && query.model) {
    and.push(query.model === 'dataforseo' ? { purpose: /^dataforseo:/ } : { model: query.model.slice(0, 100) });
  }
  if (typeof query.purpose === 'string' && query.purpose) and.push({ purpose: query.purpose.slice(0, 120) });
  const status = query.status === undefined || query.status === '' ? 'all' : String(query.status);
  if (!CALL_STATUSES.includes(status)) throw new AiUsageInputError(`"status" must be one of ${CALL_STATUSES.join(', ')}`);
  if (status === 'error') and.push({ error: { $nin: [null, ''] } });
  if (status === 'ok') and.push({ error: { $in: [null, ''] } });
  return { from, to, match: and.length === 1 ? and[0] : { $and: and } };
}

/* ─────────────────────────── summary ─────────────────────────── */

export async function getSummary(query = {}) {
  const { from, to, match } = buildCallsMatch(query);
  const [out] = await db().collection(CALLS).aggregate([
    { $match: match },
    { $facet: {
      totals: [{ $group: {
        _id: null, calls: { $sum: 1 }, cost: { $sum: costExpr }, tokens: { $sum: tokensExpr },
        aiCost: { $sum: aiCostExpr }, dataforseoCost: { $sum: dfsCostExpr },
        aiCalls: { $sum: { $cond: [isDfsExpr, 0, 1] } }, dataforseoCalls: { $sum: { $cond: [isDfsExpr, 1, 0] } },
        inputTokens: { $sum: '$usage.input_tokens' }, outputTokens: { $sum: '$usage.output_tokens' },
        cacheReadTokens: { $sum: '$usage.cache_read_input_tokens' }, cacheWriteTokens: { $sum: '$usage.cache_creation_input_tokens' },
        // a Claude call whose model has no price (a DataForSEO call without a cost is a failed request, not unpriced)
        unpricedCalls: { $sum: { $cond: [{ $and: [{ $eq: ['$costUsd', null] }, { $not: [isDfsExpr] }] }, 1, 0] } },
        errors: { $sum: { $cond: [{ $ne: ['$error', null] }, 1, 0] } },
      } }],
      runs: [{ $match: { runId: { $ne: null } } }, { $group: { _id: '$runId', cost: { $sum: costExpr } } }, { $group: { _id: null, queries: { $sum: 1 }, cost: { $sum: '$cost' } } }],
      byModel: [{ $group: { _id: { $cond: [isDfsExpr, 'dataforseo', '$model'] }, calls: { $sum: 1 }, tokens: { $sum: tokensExpr }, cost: { $sum: costExpr } } }, { $sort: { cost: -1, calls: -1 } }],
      byPurpose: [{ $group: { _id: '$purpose', calls: { $sum: 1 }, tokens: { $sum: tokensExpr }, cost: { $sum: costExpr } } }, { $sort: { cost: -1, calls: -1 } }, { $limit: 25 }],
      byDay: [{ $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } }, cost: { $sum: costExpr }, aiCost: { $sum: aiCostExpr }, dataforseoCost: { $sum: dfsCostExpr }, calls: { $sum: 1 } } }, { $sort: { _id: 1 } }],
    } },
  ]).toArray();

  const t = out?.totals?.[0] || {};
  const r = out?.runs?.[0] || {};
  const queries = r.queries || 0;
  // every day of the range, zero-filled, so the chart has no gaps
  const days = new Map((out?.byDay || []).map((d) => [d._id, d]));
  const byDay = [];
  for (let d = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); d <= to.getTime(); d += DAY_MS) {
    const key = new Date(d).toISOString().slice(0, 10);
    const day = days.get(key);
    byDay.push({ date: key, cost: day?.cost || 0, aiCost: day?.aiCost || 0, dataforseoCost: day?.dataforseoCost || 0, calls: day?.calls || 0 });
  }
  return {
    range: { from, to },
    totalCost: t.cost || 0,
    aiCost: t.aiCost || 0,
    dataforseoCost: t.dataforseoCost || 0,
    aiCalls: t.aiCalls || 0,
    dataforseoCalls: t.dataforseoCalls || 0,
    queries,
    calls: t.calls || 0,
    tokens: t.tokens || 0,
    tokenBreakdown: { input: t.inputTokens || 0, output: t.outputTokens || 0, cacheRead: t.cacheReadTokens || 0, cacheWrite: t.cacheWriteTokens || 0 },
    avgCostPerQuery: queries ? (r.cost || 0) / queries : 0,
    unpricedCalls: t.unpricedCalls || 0,
    errorCalls: t.errors || 0,
    // model 'dataforseo' = DataForSEO requests (no tokens); null = a Claude call whose model was not recorded
    byModel: (out?.byModel || []).map((m) => ({ model: m._id, calls: m.calls, tokens: m.tokens, cost: m.cost })),
    byPurpose: (out?.byPurpose || []).map((m) => ({ purpose: m._id, calls: m.calls, tokens: m.tokens, cost: m.cost })),
    byDay,
  };
}

/* ─────────────────────────── users ─────────────────────────── */

const USER_SORTS = Object.freeze({ cost: 'cost', calls: 'calls', tokens: 'tokens', queries: 'queries', lastUsed: 'lastUsed', email: 'email' });

export async function listUsers(query = {}) {
  const { from, to, match } = buildCallsMatch(query, { skipUser: true });
  const { page, limit, skip } = parsePage(query);
  const sortKey = query.sort === undefined || query.sort === '' ? 'cost' : String(query.sort);
  if (!USER_SORTS[sortKey]) throw new AiUsageInputError(`"sort" must be one of ${Object.keys(USER_SORTS).join(', ')}`);
  const dir = query.dir === 'asc' ? 1 : (query.dir === undefined || query.dir === '' || query.dir === 'desc' ? -1 : null);
  if (dir === null) throw new AiUsageInputError('"dir" must be asc or desc');
  const search = typeof query.search === 'string' ? query.search.trim().slice(0, 100) : '';

  const pipeline = [
    { $match: match },
    { $group: {
      _id: { user: '$userId', model: { $cond: [isDfsExpr, 'dataforseo', '$model'] } },
      calls: { $sum: 1 }, tokens: { $sum: tokensExpr }, cost: { $sum: costExpr },
      aiCost: { $sum: aiCostExpr }, dataforseoCost: { $sum: dfsCostExpr },
      runs: { $addToSet: '$runId' }, lastUsed: { $max: '$createdAt' },
    } },
    // top model = the Claude model with the highest cost; the DataForSEO bucket sorts last so it only wins when alone
    { $addFields: { isDfs: { $eq: ['$_id.model', 'dataforseo'] } } },
    { $sort: { isDfs: 1, cost: -1, calls: -1 } },
    { $group: {
      _id: '$_id.user',
      calls: { $sum: '$calls' }, tokens: { $sum: '$tokens' }, cost: { $sum: '$cost' },
      aiCost: { $sum: '$aiCost' }, dataforseoCost: { $sum: '$dataforseoCost' },
      runSets: { $push: '$runs' }, lastUsed: { $max: '$lastUsed' }, topModel: { $first: '$_id.model' },
    } },
    { $addFields: {
      queries: { $size: { $filter: {
        input: { $reduce: { input: '$runSets', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } },
        cond: { $ne: ['$$this', null] },
      } } },
    } },
    { $project: { runSets: 0 } },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u', pipeline: [{ $project: { email: 1, firstName: 1, lastName: 1 } }] } },
    { $addFields: {
      email: { $ifNull: [{ $first: '$u.email' }, null] },
      name: { $trim: { input: { $concat: [{ $ifNull: [{ $first: '$u.firstName' }, ''] }, ' ', { $ifNull: [{ $first: '$u.lastName' }, ''] }] } } },
    } },
    { $project: { u: 0 } },
  ];
  if (search) {
    const rx = new RegExp(escapeRx(search), 'i');
    pipeline.push({ $match: { $or: [{ email: rx }, { name: rx }] } });
  }
  pipeline.push({ $facet: {
    total: [{ $count: 'n' }],
    data: [{ $sort: { [USER_SORTS[sortKey]]: dir, _id: 1 } }, { $skip: skip }, { $limit: limit }],
  } });

  const [out] = await db().collection(CALLS).aggregate(pipeline, { allowDiskUse: true }).toArray();
  const total = out?.total?.[0]?.n || 0;
  return {
    range: { from, to },
    sort: sortKey, dir: dir === 1 ? 'asc' : 'desc',
    users: (out?.data || []).map((u) => ({
      userId: u._id ? String(u._id) : null, email: u.email, name: u.name || null,
      queries: u.queries, calls: u.calls, tokens: u.tokens, cost: u.cost, aiCost: u.aiCost, dataforseoCost: u.dataforseoCost,
      topModel: u.topModel === 'dataforseo' ? null : u.topModel, lastUsed: u.lastUsed,
    })),
    pagination: pagination(page, limit, total),
  };
}

/* ─────────────────────────── runs ─────────────────────────── */

const RUN_STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'limit_reached', 'blocked']);

export async function listRuns(query = {}) {
  const { from, to } = parseRange(query);
  const { page, limit, skip } = parsePage(query);
  const userId = optionalId(query.userId, 'userId');
  const projectId = optionalId(query.projectId, 'projectId');
  const model = typeof query.model === 'string' && query.model ? query.model.slice(0, 100) : null;
  const status = typeof query.status === 'string' && query.status ? query.status : null;
  if (status && !RUN_STATUSES.has(status)) throw new AiUsageInputError(`"status" must be one of ${[...RUN_STATUSES].join(', ')}`);

  const match = { createdAt: { $gte: from, $lte: to }, runId: { $ne: null } };
  if (userId) match.userId = userId;
  if (projectId) match.projectId = projectId;
  if (model) match.model = model;

  const pipeline = [
    { $match: match },
    { $group: { _id: '$runId', calls: { $sum: 1 }, tokens: { $sum: tokensExpr }, cost: { $sum: costExpr }, firstCall: { $min: '$createdAt' } } },
    { $lookup: { from: 'agent_runs', localField: '_id', foreignField: '_id', as: 'run',
      pipeline: [{ $project: { createdAt: 1, 'task.text': 1, 'task.kind': 1, model: 1, status: 1, 'counters.steps': 1, projectId: 1, userId: 1, taskType: 1 } }] } },
    { $unwind: { path: '$run', preserveNullAndEmptyArrays: true } },
    ...(status ? [{ $match: { 'run.status': status } }] : []),
    { $addFields: { createdAt: { $ifNull: ['$run.createdAt', '$firstCall'] } } },
    { $facet: {
      total: [{ $count: 'n' }],
      data: [
        { $sort: { createdAt: -1, _id: -1 } }, { $skip: skip }, { $limit: limit },
        { $lookup: { from: 'seoprojects', localField: 'run.projectId', foreignField: '_id', as: 'p', pipeline: [{ $project: { main_url: 1, project_name: 1 } }] } },
      ],
    } },
  ];
  const [out] = await db().collection(CALLS).aggregate(pipeline, { allowDiskUse: true }).toArray();
  const total = out?.total?.[0]?.n || 0;
  return {
    range: { from, to },
    runs: (out?.data || []).map((r) => ({
      runId: String(r._id),
      createdAt: r.createdAt,
      query: r.run?.task?.text ?? null,
      taskKind: r.run?.task?.kind ?? null,
      taskType: r.run?.taskType ?? null,
      projectId: r.run?.projectId ? String(r.run.projectId) : null,
      project: r.p?.[0] ? { domain: r.p[0].main_url || null, name: r.p[0].project_name || null } : null,
      model: r.run?.model ?? null,
      steps: r.run?.counters?.steps ?? null,
      calls: r.calls, tokens: r.tokens, cost: r.cost,
      status: r.run?.status ?? null,
    })),
    pagination: pagination(page, limit, total),
  };
}

export async function getRunDetail(runIdParam) {
  if (!isId(String(runIdParam || ''))) throw new AiUsageInputError('"runId" is not a valid id');
  const runId = oid(String(runIdParam));
  const [run, calls] = await Promise.all([
    db().collection('agent_runs').findOne({ _id: runId }, { projection: { finalSummary: 0, lease: 0, limits: 0, costPlan: 0 } }),
    db().collection(CALLS).find({ runId }).sort({ createdAt: 1, _id: 1 }).toArray(),
  ]);
  if (!run && !calls.length) return null;
  const [user, project] = await Promise.all([
    run?.userId ? db().collection('users').findOne({ _id: run.userId }, { projection: { email: 1, firstName: 1, lastName: 1 } }) : null,
    run?.projectId ? db().collection('seoprojects').findOne({ _id: run.projectId }, { projection: { main_url: 1, project_name: 1 } }) : null,
  ]);
  const totals = calls.reduce((a, c) => {
    a.calls += 1; a.cost += c.costUsd || 0;
    a.tokens += (c.usage?.input_tokens || 0) + (c.usage?.output_tokens || 0) + (c.usage?.cache_read_input_tokens || 0) + (c.usage?.cache_creation_input_tokens || 0);
    return a;
  }, { calls: 0, cost: 0, tokens: 0 });
  return {
    run: run ? {
      runId: String(run._id), createdAt: run.createdAt, finishedAt: run.finishedAt ?? null, status: run.status, stopReason: run.stopReason ?? null,
      query: run.task?.text ?? null, taskKind: run.task?.kind ?? null, taskType: run.taskType ?? null, model: run.model ?? null,
      counters: run.counters || {}, costEstimate: run.costEstimate || null,
      user: user ? { userId: String(user._id), email: user.email, name: `${user.firstName || ''} ${user.lastName || ''}`.trim() || null } : null,
      project: project ? { projectId: String(project._id), domain: project.main_url || null, name: project.project_name || null } : null,
    } : null,
    totals,
    calls: calls.map((c, i) => ({
      index: i + 1, id: String(c._id), createdAt: c.createdAt, purpose: c.purpose, model: c.model, step: c.step ?? null, attempt: c.attempt ?? 1,
      inputTokens: c.usage?.input_tokens || 0, outputTokens: c.usage?.output_tokens || 0,
      cacheReadTokens: c.usage?.cache_read_input_tokens || 0, cacheWriteTokens: c.usage?.cache_creation_input_tokens || 0,
      cacheTtl: c.cacheTtl ?? null, costUsd: c.costUsd ?? null, requestId: c.requestId ?? null, error: c.error ?? null,
    })),
  };
}

/* ─────────────────────────── calls ─────────────────────────── */

/**
 * Individual llm_calls rows (Claude + DataForSEO), newest first, with the user and project named. Same filters as the summary
 * (type, userId incl. "none", projectId, model, purpose, status). Never returns prompts (they are not stored).
 */
export async function listCalls(query = {}) {
  const { from, to, match } = buildCallsMatch(query);
  const { page, limit, skip } = parsePage(query, 100, 25);
  const [out] = await db().collection(CALLS).aggregate([
    { $match: match },
    { $facet: {
      total: [{ $count: 'n' }],
      totals: [{ $group: { _id: null, cost: { $sum: costExpr }, tokens: { $sum: tokensExpr } } }],
      data: [
        { $sort: { createdAt: -1, _id: -1 } }, { $skip: skip }, { $limit: limit },
        { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'u', pipeline: [{ $project: { email: 1, firstName: 1, lastName: 1 } }] } },
        { $lookup: { from: 'seoprojects', localField: 'projectId', foreignField: '_id', as: 'p', pipeline: [{ $project: { main_url: 1 } }] } },
      ],
    } },
  ], { allowDiskUse: true }).toArray();
  const total = out?.total?.[0]?.n || 0;
  return {
    range: { from, to },
    totals: { calls: total, cost: out?.totals?.[0]?.cost || 0, tokens: out?.totals?.[0]?.tokens || 0 },
    calls: (out?.data || []).map((c) => {
      const u = c.u?.[0]; const p = c.p?.[0];
      const dfs = typeof c.purpose === 'string' && c.purpose.startsWith('dataforseo:');
      return {
        id: String(c._id), createdAt: c.createdAt, type: dfs ? 'dataforseo' : 'ai',
        purpose: c.purpose ?? null, endpoint: dfs ? c.purpose.slice('dataforseo:'.length) : null,
        model: c.model ?? null, step: c.step ?? null, attempt: c.attempt ?? null,
        userId: c.userId ? String(c.userId) : null, userEmail: u?.email ?? null,
        userName: u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || null : null, userFromProject: Boolean(c.userFromProject),
        projectId: c.projectId ? String(c.projectId) : null, project: p?.main_url ?? null,
        runId: c.runId ? String(c.runId) : null,
        inputTokens: c.usage?.input_tokens || 0, outputTokens: c.usage?.output_tokens || 0,
        cacheReadTokens: c.usage?.cache_read_input_tokens || 0, cacheWriteTokens: c.usage?.cache_creation_input_tokens || 0,
        costUsd: c.costUsd ?? null, error: c.error ?? null, requestId: c.requestId ?? null,
      };
    }),
    pagination: pagination(page, limit, total),
  };
}

/** What the filter dropdowns offer for a date range: models (+ "dataforseo"), purposes / endpoints and projects that have rows. */
export async function getFilterOptions(query = {}) {
  const { from, to } = parseRange(query);
  const [out] = await db().collection(CALLS).aggregate([
    { $match: { createdAt: { $gte: from, $lte: to } } },
    { $facet: {
      models: [{ $group: { _id: { $cond: [isDfsExpr, 'dataforseo', '$model'] }, calls: { $sum: 1 } } }, { $sort: { calls: -1 } }],
      purposes: [{ $group: { _id: '$purpose', calls: { $sum: 1 }, cost: { $sum: costExpr } } }, { $sort: { _id: 1 } }, { $limit: 200 }],
      projects: [
        { $match: { projectId: { $ne: null } } }, { $group: { _id: '$projectId', calls: { $sum: 1 } } }, { $sort: { calls: -1 } }, { $limit: 200 },
        { $lookup: { from: 'seoprojects', localField: '_id', foreignField: '_id', as: 'p', pipeline: [{ $project: { main_url: 1 } }] } },
      ],
    } },
  ]).toArray();
  return {
    range: { from, to },
    models: (out?.models || []).filter((m) => m._id).map((m) => ({ model: m._id, calls: m.calls })),
    purposes: (out?.purposes || []).filter((p) => p._id).map((p) => ({
      purpose: p._id, type: p._id.startsWith('dataforseo:') ? 'dataforseo' : 'ai', calls: p.calls, cost: p.cost,
    })),
    projects: (out?.projects || []).map((p) => ({ projectId: String(p._id), project: p.p?.[0]?.main_url ?? null, calls: p.calls })),
  };
}

export default { getSummary, listUsers, listRuns, listCalls, getFilterOptions, getRunDetail, parseRange, parsePage, buildCallsMatch, AiUsageInputError };
