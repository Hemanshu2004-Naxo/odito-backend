/**
 * The ONE place Odito sends HTTP requests to the Anthropic Messages API, and the central AI usage log.
 *
 * Every Claude call goes through callClaude (plain) or streamClaude (stream: true). After every call, success or
 * failure, one row is inserted into `llm_calls`:
 *   { runId, userId, projectId, purpose, step, attempt, model, requestId, usage {...}, costUsd, cacheTtl, error, createdAt }
 * and, when the call belongs to an agent run (ctx.runId), that run's counters and costEstimate.usd are raised with $inc
 * (never $set), so the run's totals are always the sum of its llm_calls rows.
 *
 * DataForSEO calls are logged into the same collection by logDataForSeoCall (purpose `dataforseo:<endpoint>`,
 * model null, costUsd = the response's `cost`).
 *
 * Never logged: API keys, headers, prompt or response text (the user's query lives on agent_runs.task.text).
 *
 * Both functions return a standard `Response`, so the existing clients keep their own status handling and error codes.
 * Tests that replace globalThis.fetch keep working: fetch is looked up at call time.
 *
 * ctx = { runId, userId, projectId, purpose, step, attempt }. userId / projectId fall back to the HTTP request that
 * started the work (llmRequestContext middleware), so a call made while serving a signed-in user is attributed to them.
 *
 * Nothing else may call api.anthropic.com: src/services/ai/llm.boundary.test.js fails if another file does.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import { computeCostUsd, priceFor } from '../../config/modelPrices.js';

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const LLM_CALLS_COLLECTION = 'llm_calls';
const AGENT_RUNS_COLLECTION = 'agent_runs';

// ── request attribution ─────────────────────────────────────────────────────────────────────────────────────────────
const requestStore = new AsyncLocalStorage();

/**
 * Express middleware (mounted before the routes): remembers the request so a Claude / DataForSEO call made while serving
 * it can name the signed-in user and the project. req.user is read lazily, at call time, because auth runs later.
 */
export function llmRequestContext(req, _res, next) {
  requestStore.run({ req }, () => next());
}

/**
 * Runs fn with an explicit attribution (background jobs that know their user / project). Merges with the attribution already in effect:
 * a value given here wins, a missing one (null / undefined) keeps the outer one (e.g. the signed-in user of the request that started it).
 */
export function withLlmContext(ctx, fn) {
  const given = Object.fromEntries(Object.entries(ctx || {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  return requestStore.run({ ctx: { ...ambient(), ...given } }, fn);
}

function ambient() {
  const store = requestStore.getStore();
  if (!store) return {};
  if (store.ctx) return store.ctx;
  const req = store.req;
  if (!req) return {};
  const userId = req.user?.id || req.user?._id || req.userId || null;
  const projectId = req.params?.projectId || req.body?.projectId || req.query?.projectId || null;
  return { userId, projectId };
}

// ── row building ────────────────────────────────────────────────────────────────────────────────────────────────────
const toId = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof mongoose.Types.ObjectId) return v;
  const s = String(v);
  return /^[a-f0-9]{24}$/i.test(s) ? new mongoose.Types.ObjectId(s) : null;
};
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const short = (v, max) => (v === null || v === undefined ? null : String(v).slice(0, max));

function normalizeCtx(ctx = {}) {
  const amb = ambient();
  return {
    runId: toId(ctx.runId ?? amb.runId),
    userId: toId(ctx.userId ?? amb.userId),
    projectId: toId(ctx.projectId ?? amb.projectId),
    purpose: short(ctx.purpose || amb.purpose || 'unknown', 80),
    step: int(ctx.step),
    attempt: int(ctx.attempt) ?? 1,
  };
}

/** The usage block kept on a row: the four token counts, zero when absent. */
export function pickUsage(u) {
  const x = u && typeof u === 'object' ? u : {};
  const v = (k) => (Number.isFinite(x[k]) && x[k] > 0 ? x[k] : 0);
  return {
    input_tokens: v('input_tokens'),
    output_tokens: v('output_tokens'),
    cache_read_input_tokens: v('cache_read_input_tokens'),
    cache_creation_input_tokens: v('cache_creation_input_tokens'),
  };
}

/** '1h' when every cache_control in the request asks for 1h, '5m' when any cache_control is present, else null. */
export function cacheTtlOf(params) {
  const ttls = [];
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) { for (const x of node) visit(x, depth + 1); return; }
    if (node.cache_control && typeof node.cache_control === 'object') ttls.push(node.cache_control.ttl === '1h' ? '1h' : '5m');
    if (Array.isArray(node.content)) visit(node.content, depth + 1);
  };
  if (params?.cache_control) ttls.push(params.cache_control.ttl === '1h' ? '1h' : '5m');
  visit(params?.system); visit(params?.tools); visit(params?.messages);
  if (!ttls.length) return null;
  return ttls.every((t) => t === '1h') ? '1h' : '5m';
}

const warnedModels = new Set();
let logger = (level, msg) => console[level === 'warn' ? 'warn' : 'error'](msg);
/** Tests replace the logger. */
export function setLlmLogger(fn) { logger = fn; }

function dbReady() {
  return mongoose.connection?.readyState === 1 && !!mongoose.connection.db;
}

/**
 * Inserts one llm_calls row and, for an agent run, $inc's its totals. Never throws (a failed write is logged).
 * Skipped without a database connection (unit tests, scripts), so it can never hang on mongoose's command buffer.
 */
export async function recordLlmCall(row) {
  if (!dbReady()) return null;
  const db = mongoose.connection.db;
  try {
    const doc = { ...row, createdAt: row.createdAt || new Date() };
    // A background call (scan worker, scheduled job) knows its project but not who asked: it is charged to the project's owner.
    if (!doc.userId && doc.projectId) {
      const p = await db.collection('seoprojects').findOne({ _id: doc.projectId }, { projection: { user_id: 1 } });
      if (p?.user_id) { doc.userId = p.user_id; doc.userFromProject = true; }
    }
    const { insertedId } = await db.collection(LLM_CALLS_COLLECTION).insertOne(doc);
    if (doc.runId && doc.model) {
      const u = doc.usage || {};
      const inc = {
        'counters.inputTokens': u.input_tokens || 0,
        'counters.outputTokens': u.output_tokens || 0,
        'counters.cacheReadTokens': u.cache_read_input_tokens || 0,
        'counters.cacheWriteTokens': u.cache_creation_input_tokens || 0,
        'costEstimate.usd': doc.costUsd || 0,
      };
      const update = { $inc: inc };
      if (doc.costUsd === null) update.$set = { 'costEstimate.pricingKnown': false };
      await db.collection(AGENT_RUNS_COLLECTION).updateOne({ _id: doc.runId }, update);
    }
    return insertedId;
  } catch (e) {
    logger('error', `[LLM] llm_calls write failed | purpose=${row?.purpose} | ${e?.message}`);
    return null;
  }
}

/** Builds and records the row for one Claude call. Exported for the agent test harness (scripted model). */
export async function logClaudeCall({ ctx, model, usage, requestId = null, error = null, cacheTtl = null }) {
  const c = normalizeCtx(ctx);
  const u = pickUsage(usage);
  const costUsd = computeCostUsd(model, usage, cacheTtl);
  if (costUsd === null && model && !priceFor(model) && !warnedModels.has(model)) {
    warnedModels.add(model);
    logger('warn', `[LLM] no price for model "${model}" in src/config/modelPrices.js: costUsd stored as null`);
  }
  return recordLlmCall({
    ...c, model: short(model, 100), requestId: short(requestId, 120), usage: u, costUsd, cacheTtl, error: short(error, 120),
  });
}

// ── Claude ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const parseParams = (params) => {
  if (typeof params === 'string') { try { return { body: params, obj: JSON.parse(params) }; } catch { return { body: params, obj: {} }; } }
  return { body: JSON.stringify(params), obj: params || {} };
};

const errorCodeOf = (error, signal) => {
  if (error?.name === 'AbortError' || signal?.aborted) return 'ABORTED';
  return `NETWORK:${short(error?.cause?.code || error?.code || error?.name || 'unknown', 40)}`;
};

const DEFAULT_HEADERS = Object.freeze({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01' });

/** The body as text (a test double may only have json()). */
async function readText(res) {
  if (typeof res.text === 'function') return res.text();
  if (typeof res.json === 'function') return JSON.stringify(await res.json());
  return '';
}

/** A Response carrying what was read, for the caller's own status handling. */
function rewrap(res, body) {
  let headers = res.headers;
  if (!(headers instanceof Headers)) {
    headers = new Headers();
    for (const k of ['content-type', 'retry-after', 'request-id']) { const v = res.headers?.get?.(k); if (v) headers.set(k, v); }
  }
  return new Response(body, { status: res.status || 200, statusText: res.statusText || '', headers });
}

/**
 * One Messages API request (non-streamed). Returns a Response with the same status, headers and body the API sent.
 * @param {object|string} params the request body
 * @param {object} ctx { runId, userId, projectId, purpose, step, attempt }
 * @param {{ headers: object, signal?: AbortSignal, url?: string }} opts headers are the caller's (they carry the key)
 */
export async function callClaude(params, ctx = {}, { headers = DEFAULT_HEADERS, signal, url = ANTHROPIC_MESSAGES_URL } = {}) {
  const { body, obj } = parseParams(params);
  const model = obj.model || null;
  const cacheTtl = cacheTtlOf(obj);
  let res;
  try {
    res = await globalThis.fetch(url, { method: 'POST', headers, body, signal });
  } catch (error) {
    await logClaudeCall({ ctx, model, usage: null, error: errorCodeOf(error, signal), cacheTtl });
    throw error;
  }
  const requestId = res.headers?.get?.('request-id') || null;
  let text;
  try {
    text = await readText(res);
  } catch (error) {
    await logClaudeCall({ ctx, model, usage: null, requestId, error: errorCodeOf(error, signal), cacheTtl });
    throw error;
  }
  let usage = null; let servedModel = model;
  if (res.ok) {
    try { const data = JSON.parse(text); usage = data?.usage || null; servedModel = data?.model || model; } catch { /* the caller reports bad JSON */ }
  }
  await logClaudeCall({ ctx, model: servedModel, usage, requestId, error: res.ok ? null : `HTTP_${res.status}`, cacheTtl });
  return rewrap(res, text);
}

/** Reads usage out of a Messages API event stream (message_start + message_delta), as the SDK's finalMessage() does. */
export async function readStreamUsage(stream) {
  const usage = {}; let model = null; let error = null;
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = '';
  const handle = (raw) => {
    const line = raw.split('\n').find((l) => l.startsWith('data:'));
    if (!line) return;
    let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch { return; }
    if (ev.type === 'message_start') { model = ev.message?.model || model; Object.assign(usage, ev.message?.usage || {}); }
    else if (ev.type === 'message_delta' && ev.usage) {
      for (const [k, v] of Object.entries(ev.usage)) if (v !== null && v !== undefined) usage[k] = v;
    } else if (ev.type === 'error') error = `STREAM:${short(ev.error?.type || 'error', 40)}`;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let i;
      while ((i = buffer.indexOf('\n\n')) !== -1) { handle(buffer.slice(0, i)); buffer = buffer.slice(i + 2); }
    }
    if (buffer.trim()) handle(buffer);
  } catch (e) {
    error = error || (e?.name === 'AbortError' ? 'ABORTED' : 'STREAM_READ_FAILED');
  }
  return { usage, model, error };
}

/**
 * One streamed Messages API request (the caller sets stream: true in params). Returns a Response whose body is the
 * event stream; a copy of the stream is read here for the final usage, and the row is written when the stream ends
 * (an aborted or broken stream is logged with the usage seen so far and an error code). A non-stream answer (an
 * error, a proxy, a test double) is handled like callClaude.
 */
export async function streamClaude(params, ctx = {}, { headers = DEFAULT_HEADERS, signal, url = ANTHROPIC_MESSAGES_URL } = {}) {
  const { body, obj } = parseParams(params);
  const model = obj.model || null;
  const cacheTtl = cacheTtlOf(obj);
  let res;
  try {
    res = await globalThis.fetch(url, { method: 'POST', headers, body, signal });
  } catch (error) {
    await logClaudeCall({ ctx, model, usage: null, error: errorCodeOf(error, signal), cacheTtl });
    throw error;
  }
  const isStream = res.ok && typeof res.body?.tee === 'function' && /text\/event-stream/i.test(res.headers?.get?.('content-type') || '');
  if (!isStream) {
    const requestId = res.headers?.get?.('request-id') || null;
    let text;
    try { text = await readText(res); } catch (error) {
      await logClaudeCall({ ctx, model, usage: null, requestId, error: errorCodeOf(error, signal), cacheTtl });
      throw error;
    }
    let usage = null; let servedModel = model;
    if (res.ok) { try { const d = JSON.parse(text); usage = d?.usage || null; servedModel = d?.model || model; } catch { /* caller */ } }
    await logClaudeCall({ ctx, model: servedModel, usage, requestId, error: res.ok ? null : `HTTP_${res.status}`, cacheTtl });
    return rewrap(res, text);
  }
  const requestId = res.headers.get('request-id') || null;
  const [forCaller, forUsage] = res.body.tee();
  // Not awaited here: the caller reads its copy at its own pace; this copy is read alongside it.
  readStreamUsage(forUsage)
    .then(({ usage, model: served, error }) => logClaudeCall({
      ctx, model: served || model, usage, requestId, error: error || (signal?.aborted ? 'ABORTED' : null), cacheTtl,
    }))
    .catch(() => {});
  return rewrap(res, forCaller);
}

// ── DataForSEO ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** 'https://api.dataforseo.com/v3/serp/google/organic/task_get/regular/<id>' -> 'serp/google/organic/task_get/regular' */
export function dataForSeoEndpoint(url) {
  let path = String(url || '');
  try { path = new URL(path).pathname; } catch { /* already a path */ }
  path = path.replace(/^\/?v3\//, '').replace(/^\//, '');
  // drop ids (task uuids, numbers) so endpoints group
  return path.split('/').filter((s) => s && !/^[0-9a-f-]{16,}$/i.test(s) && !/^\d+$/.test(s)).join('/').slice(0, 120);
}

const dfsErrorCode = (error) => {
  if (!error) return null;
  if (error.response?.status) return `HTTP_${error.response.status}`;
  if (error.apiStatusCode) return `DFS_${error.apiStatusCode}`;
  return short(error.code || error.message || 'error', 120);
};

/**
 * Logs one DataForSEO request into llm_calls: purpose `dataforseo:<endpoint>`, model null, costUsd = the response
 * envelope's `cost` (USD; null when the response carried none, e.g. a network error). `data` is the parsed body.
 * A free GET (task polling, location lists) with zero cost is not logged unless `always` is set, so polling cannot flood
 * the log. Fire-and-forget: returns at once and never throws, so a DataForSEO request never waits on the log write.
 */
export function logDataForSeoCall({ url, data = null, error = null, ctx = {}, method = 'POST', always = false, perTask = null }) {
  try {
    // A batched request (several projects' tasks in one task_post): one row per task, each with that task's own `cost` and attribution.
    if (Array.isArray(perTask) && perTask.length && Array.isArray(data?.tasks) && !error) {
      data.tasks.forEach((t, i) => {
        const cost = Number.isFinite(t?.cost) ? t.cost : null;
        // only the task's own attribution (no ambient fallback: the tick that sends a batch is not who the tasks are for)
        const c = { runId: null, userId: toId(perTask[i]?.userId), projectId: toId(perTask[i]?.projectId), purpose: short(`dataforseo:${dataForSeoEndpoint(url)}`, 80), step: null, attempt: 1 };
        recordLlmCall({
          ...c, model: null, requestId: null, usage: pickUsage(null), costUsd: cost, cacheTtl: null,
          error: t?.status_code && t.status_code !== 20100 && t.status_code !== 20000 ? `DFS_${t.status_code}` : null,
        }).catch(() => {});
      });
      return null;
    }
    const cost = Number.isFinite(data?.cost) ? data.cost : null;
    if (method === 'GET' && !error && !always && !(cost > 0)) return null;
    const c = normalizeCtx({ ...ctx, purpose: `dataforseo:${dataForSeoEndpoint(url)}` });
    recordLlmCall({
      ...c, model: null, requestId: null, usage: pickUsage(null), costUsd: cost, cacheTtl: null, error: dfsErrorCode(error),
    }).catch(() => {});
  } catch { /* never break the caller */ }
  return null;
}

export default { callClaude, streamClaude, logClaudeCall, logDataForSeoCall, recordLlmCall, llmRequestContext, withLlmContext };
