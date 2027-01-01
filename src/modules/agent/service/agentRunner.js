/**
 * agentRunner — the AI SEO agent loop (Phase 4). Claude runs as a background task IN THIS NODE PROCESS (never on the
 * Python jobs queue), calls only the Phase 3 tools through registry.runTool(), creates proposals (never writes), and
 * stops cleanly on finish, limits or cancel.
 *
 *   startRun()  checks (kill switch, task, plan allowance, daily token cap, start rate, concurrency), stores the run as
 *               "queued" and schedules it. Returns the run id.
 *   execute     claims the run (queued -> running, with a lease), builds the server-side tool context (runId = the run's
 *               ObjectId), then loops: model call -> record usage -> handle stop_reason -> run every tool_use block in
 *               order through runTool -> return exactly one tool_result per tool_use_id.
 *               Before every model call and every tool call it checks: cancel, steps, tool calls, token budget, daily
 *               cap and the wall clock. Cancel and the wall clock abort an in-flight model request.
 *   cancel()    queued -> cancelled at once; running here -> abort now; running elsewhere -> cancelRequested, picked up by
 *               that instance's next lease renewal.
 *   recovery    a run whose lease expired (dead process) becomes "interrupted"; it is never resumed and no tool call is
 *               ever repeated.
 *
 * Nothing from model output ever reaches ctx; tools are only executed by runTool.
 */
import os from 'node:os';
import mongoose from 'mongoose';
import AgentRun, { ACTIVE_RUN_STATUSES, runExpiry } from '../model/AgentRun.js';
import AgentRunStep, { PREVIEW_CHARS } from '../model/AgentRunStep.js';
import { agentRunConfig, estimateCostUsd } from '../config.js';
import { AGENT_PROMPT_VERSION, systemBlocks, taskMessage, cleanCustomText, historyMessages } from '../prompt/agentPrompt.js';
import { buildToolContext } from '../tools/context.js';
import { summarizeInput } from './toolCallLog.js';
import { totalTokens } from './usageCounterService.js';
import { emitAgentEvent } from './agentEvents.js';
import { createAnswerStream } from './answerStream.js';
import { AGENT_LLM_ERROR, AgentLlmError } from '../llm/agentLlm.js';
import { costPlan, costControlsConfig, precheck, connectionNotes, requestThinking, selectTools, applySuggestFirst, utcDayStart } from '../costControls.js';
import { trimToolResult, requestRefs } from '../tools/resultTrim.js';
import { capabilityText } from '../capabilities.js';

export const RUN_ERROR = Object.freeze({
  DISABLED: 'AGENT_RUNS_DISABLED',
  INVALID_TASK: 'INVALID_TASK',
  PLAN_NOT_ALLOWED: 'PLAN_NOT_ALLOWED',
  PLAN_LIMIT: 'PLAN_LIMIT_REACHED',
  DAILY_TOKEN_CAP: 'DAILY_TOKEN_CAP_REACHED',
  RATE_LIMITED: 'RUN_RATE_LIMITED',
  PROJECT_BUSY: 'TOO_MANY_ACTIVE_RUNS',
  GLOBAL_BUSY: 'AGENT_BUSY',
  NOT_CONFIGURED: 'LLM_NOT_CONFIGURED',
  NOT_FOUND: 'RUN_NOT_FOUND',
  CONVERSATION_NOT_FOUND: 'CONVERSATION_NOT_FOUND',
  CONVERSATION_BUSY: 'CONVERSATION_BUSY',
  DAILY_BUDGET: 'DAILY_BUDGET_REACHED',
  SITE_DAILY_BUDGET: 'SITE_DAILY_BUDGET_REACHED',
});

/** Mongo filter for every run of one chat (older runs have no conversationId: the first run's _id is the chat id). */
export const conversationFilter = (projectId, conversationId) => ({
  projectId: new mongoose.Types.ObjectId(String(projectId)),
  $or: [{ conversationId: new mongoose.Types.ObjectId(String(conversationId)) }, { _id: new mongoose.Types.ObjectId(String(conversationId)), conversationId: null }],
});

/** Stop reasons a run can end with (besides the model's own end_turn / max_tokens / refusal / unknown values). */
export const STOP = Object.freeze({
  END_TURN: 'end_turn', CANCELLED: 'cancelled', MAX_STEPS: 'max_steps', MAX_TOOL_CALLS: 'max_tool_calls',
  TOKEN_BUDGET: 'token_budget', DAILY_TOKEN_CAP: 'daily_token_cap', WALL_CLOCK: 'wall_clock', MAX_TOKENS: 'max_tokens',
  REFUSAL: 'refusal', MODEL_ERROR: 'model_error', INTERNAL: 'internal_error', INTERRUPTED: 'interrupted', CONTEXT: 'context_error',
  // Cost controls: the same tool with the same input asked for twice; a missing connection found before any model call.
  REPEAT_TOOL: 'repeat_tool_call', PRECHECK: 'precheck',
});

/** Stable JSON (sorted keys) of a tool input, to spot the same call made twice. */
const stableKey = (name, input) => {
  const norm = (v) => (Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v);
  try { return `${name}:${JSON.stringify(norm(input ?? null))}`; } catch { return `${name}:?`; }
};

/** Simple tasks (step cap 4): one extra line asking for reads, then proposals, each batched in ONE step. */
export const BATCH_HINT = 'To keep this quick: make all the reads you need in one step (several tool calls at once), then make all your proposals in one step.';

/** "This website is https://naxonify.com. ..." from the project's main URL; null when it is not a usable http(s) URL. */
export function siteLine(mainUrl) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(String(mainUrl || '')) ? String(mainUrl) : `https://${String(mainUrl || '')}`); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return null;
  return `This website is ${u.origin}. A page named by its path (like /about) is on this website: use ${u.origin}/about as its full URL.`;
}

/** The server's note when a run stops at its step cap or on a repeated call ("Partial"): what is kept, and how to go on. */
export function partialSummary(proposalCount) {
  const kept = proposalCount ? ` ${proposalCount} proposal${proposalCount === 1 ? ' is' : 's are'} waiting for your approval.` : ' No changes were made to your site.';
  return `I stopped here to keep this run short.${kept} Ask me to continue and I will pick up where I left off.`;
}

export class AgentRunError extends Error {
  constructor(code, message, statusCode = 400, details = null) { super(message); this.name = 'AgentRunError'; this.code = code; this.statusCode = statusCode; this.details = details; }
}

/**
 * A tool call the model WROTE AS TEXT (e.g. "<invoke_tool> name: summarize_dataset ...") instead of a real tool_use
 * block. It is never a valid answer: it runs nothing and must never be shown to the owner as the reply.
 */
const TEXT_TOOL_CALL_RX = /<\/?\s*(invoke_tool|tool_call|tool_use|function_calls|invoke|antml:invoke)\b|^\s*name:\s*[a-z_]+\s*\n\s*arguments:/im;
export const looksLikeTextToolCall = (text) => typeof text === 'string' && TEXT_TOOL_CALL_RX.test(text);
/** The answer text with any written-out tool call removed (empty when nothing else was said). */
export const stripTextToolCalls = (text) => (typeof text !== 'string' ? text : text
  .replace(/<\s*(invoke_tool|tool_call|tool_use|function_calls|antml:invoke|invoke)\b[\s\S]*?(<\/\s*\1\s*>|$)/gi, '')
  .replace(/^\s*name:\s*[a-z_]+\s*\n\s*arguments:.*$/gim, '')
  .trim());
/** The part of a half-written answer that may be shown live: stops before a written-out tool call, or what may become one. */
export function liveAnswerText(text) {
  const at = text.search(TEXT_TOOL_CALL_RX);
  if (at !== -1) return text.slice(0, at);
  return text.replace(/<[^<>\n]{0,20}$/, '').replace(/(^|\n)[ \t]*name:[ \t]*[a-z_]*[ \t]*(\n[ \t]*[a-z]*)?$/i, '$1');
}
/** A cut-off answer and its continuation as one text: a new line before a list item, heading or table row, else a space where none was written. */
export function joinContinuation(before, after) {
  if (!before || !after) return before || after;
  if (/\s$/.test(before) || /^[\s.,;:!?)\]%]/.test(after)) return before + after;
  return before + (/^([-*•]\s|#{1,4}\s|\d+[.)]\s|\|)/.test(after) ? '\n' : ' ') + after;
}
const NO_ANSWER_TEXT = 'I could not finish this answer. Please ask again.';

const trim = (s, max = PREVIEW_CHARS) => (typeof s === 'string' ? (s.length > max ? `${s.slice(0, max)}…[${s.length} chars]` : s) : null);
const oid = (v) => new mongoose.Types.ObjectId(String(v));

/** Default loaders: the project and the user, fresh from the database at execution time. */
async function defaultLoadProjectAndUser(projectId, userId) {
  const [{ default: SeoProject }, { default: User }] = await Promise.all([
    import('../../app_user/model/SeoProject.js'),
    import('../../user/model/User.js'),
  ]);
  const [project, user] = await Promise.all([
    SeoProject.findById(projectId).select('user_id project_name main_url industry').lean(),
    User.findById(userId).select('subscription').lean(),
  ]);
  return { project, user };
}

/**
 * @param {object} deps all injectable for tests
 */
/** The authorFix context a server caller passed (issue code + pages with their fix task ids), or null. */
function cleanAuthorFix(fix) {
  if (!fix || typeof fix.issueCode !== 'string' || !Array.isArray(fix.pages)) return null;
  const pages = fix.pages
    .filter((p) => p && typeof p.url === 'string' && /^https?:\/\//i.test(p.url) && /^[0-9a-f]{24}$/i.test(String(p.taskId)))
    .slice(0, 50)
    .map((p) => ({ url: p.url.slice(0, 2048), taskId: new mongoose.Types.ObjectId(String(p.taskId)) }));
  const checkId = /^[0-9a-f]{24}$/i.test(String(fix.checkId || '')) ? new mongoose.Types.ObjectId(String(fix.checkId)) : null;
  return pages.length || checkId ? { issueCode: fix.issueCode.slice(0, 64), pages, checkId } : null;
}

export function createAgentRunner({
  Run = AgentRun,
  Step = AgentRunStep,
  llm,
  getRegistry,
  counters,
  loadProjectAndUser = defaultLoadProjectAndUser,
  buildContext = buildToolContext,
  getAllowance = null,
  emit = emitAgentEvent,
  config = agentRunConfig(),
  now = () => new Date(),
  holder = `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`,
  log = () => {},
  schedule = (fn) => setImmediate(fn),
  // Cost controls (agent/costControls.js): per-task model, thinking, tools, caps, precheck, result trimming and the daily
  // budget. null = off (one model, every tool, global caps): what tests built before cost controls get.
  // { env, dailyBudgetUsd, maxToolResultChars, keepModel? }  keepModel: keep config.model (the dev fake) for every task.
  cost = null,
  // Alt-text vision (tools/altVision.js, AGENT_ALT_TEXT_VISION=true): { imageBlocks(ctx, resultText) }. null = off.
  vision = null,
} = {}) {
  const controllers = new Map(); // runId -> AbortController (runs executing in THIS process)
  const running = new Map();     // runId -> Promise

  const allowanceOf = async (planId) => (getAllowance || (await import('../../../config/plans.js')).getAgentAllowance)(planId);

  /** Estimated USD of the agent runs created today (UTC): all sites, or one site. Running runs count with their cost so far. */
  async function todaySpendUsd(projectId = null) {
    const rows = await Run.aggregate([
      { $match: { createdAt: { $gte: utcDayStart(now()) }, ...(projectId ? { projectId: oid(projectId) } : {}) } },
      { $group: { _id: null, usd: { $sum: '$costEstimate.usd' } } },
    ]);
    return Math.round((rows[0]?.usd || 0) * 1_000_000) / 1_000_000;
  }

  // ── start ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function startRun({ projectId, userId, planId = null, task, conversationId = null, weeklyTaskId = null, authorFix = null, origin = null }) {
    if (!config.runsEnabled) throw new AgentRunError(RUN_ERROR.DISABLED, 'Agent runs are turned off.', 503);
    if (!llm.isAvailable()) throw new AgentRunError(RUN_ERROR.NOT_CONFIGURED, 'The AI provider is not configured.', 503);
    const kind = task?.kind;
    if (kind !== 'fix_issues' && kind !== 'custom') throw new AgentRunError(RUN_ERROR.INVALID_TASK, 'kind must be "fix_issues" or "custom".');
    const text = kind === 'custom' ? cleanCustomText(task.text, config.customTextMaxChars) : null;
    // Any message that is not blank is accepted: "Hi", "ok" and "yes" are normal chat messages (owner rule: every message works).
    if (kind === 'custom' && !text) throw new AgentRunError(RUN_ERROR.INVALID_TASK, 'Type a message first (up to 1000 characters).');
    let maxProposals = config.defaultMaxProposals;
    if (task.maxProposals !== undefined && task.maxProposals !== null) {
      const n = Number(task.maxProposals);
      if (!Number.isInteger(n) || n < 1 || n > config.maxProposalsCeiling) throw new AgentRunError(RUN_ERROR.INVALID_TASK, `maxProposals must be 1-${config.maxProposalsCeiling}.`);
      maxProposals = n;
    }

    // A follow-up joins an existing chat of THIS project; one message at a time per chat.
    let chatId = null;
    if (conversationId !== null && conversationId !== undefined && conversationId !== '') {
      if (typeof conversationId !== 'string' || !/^[0-9a-f]{24}$/i.test(conversationId)) throw new AgentRunError(RUN_ERROR.INVALID_TASK, 'conversationId is not a valid id.');
      chatId = oid(conversationId);
    }
    const inChat = chatId ? conversationFilter(projectId, conversationId) : null;
    const allowance = await allowanceOf(planId);
    const hasMonthlyCap = Number.isInteger(allowance.monthlyRuns) || Number.isInteger(allowance.monthlyTokens);
    // Every check below reads the database. They are read together (one wait, not ten: the owner is looking at
    // "Thinking…") and then judged in order.
    const [chatExists, chatBusy, month, day, activeInProject, activeGlobal, spentToday, spentOnSite, earlierTasks, earlierFix] = await Promise.all([
      inChat ? Run.exists(inChat) : null,
      inChat ? Run.exists({ ...inChat, status: { $in: ACTIVE_RUN_STATUSES } }) : null,
      hasMonthlyCap ? counters.get('user_month', userId, now()) : null,
      counters.get('user_day', userId, now()),
      Run.countDocuments({ projectId: oid(projectId), status: { $in: ACTIVE_RUN_STATUSES } }),
      Run.countDocuments({ status: { $in: ACTIVE_RUN_STATUSES } }),
      cost && cost.dailyBudgetUsd > 0 ? todaySpendUsd() : null,
      cost && cost.dailyBudgetPerSiteUsd > 0 ? todaySpendUsd(projectId) : null,
      cost && inChat && kind === 'custom' ? Run.find(inChat).sort({ createdAt: -1 }).limit(5).select('task').lean().catch(() => []) : [],
      inChat && !authorFix ? Run.findOne({ ...inChat, $or: [{ 'authorFix.pages.0': { $exists: true } }, { 'authorFix.checkId': { $type: 'objectId' } }] }, { authorFix: 1 }).sort({ createdAt: -1 }).lean().catch(() => null) : null,
    ]);
    if (inChat) {
      if (!chatExists) throw new AgentRunError(RUN_ERROR.CONVERSATION_NOT_FOUND, 'This chat was not found. Start a new chat.', 404);
      if (chatBusy) {
        throw new AgentRunError(RUN_ERROR.CONVERSATION_BUSY, 'odito is still working on the last message in this chat. Wait for it to finish or stop it.', 409);
      }
    }

    // Plan allowance (config/plans.js; null = unlimited), counted from agent_usage_counters.
    if (!allowance.allowed) throw new AgentRunError(RUN_ERROR.PLAN_NOT_ALLOWED, 'Your plan does not include the AI SEO agent.', 403);
    if (hasMonthlyCap) {
      if (Number.isInteger(allowance.monthlyRuns) && (month?.runs || 0) >= allowance.monthlyRuns) throw new AgentRunError(RUN_ERROR.PLAN_LIMIT, 'Your plan\'s monthly agent runs are used up.', 429, { limit: 'monthly_runs' });
      if (Number.isInteger(allowance.monthlyTokens) && totalTokens(month) >= allowance.monthlyTokens) throw new AgentRunError(RUN_ERROR.PLAN_LIMIT, 'Your plan\'s monthly agent usage is used up.', 429, { limit: 'monthly_tokens' });
    }
    if (totalTokens(day) >= config.dailyTokenCapPerUser) throw new AgentRunError(RUN_ERROR.DAILY_TOKEN_CAP, 'Today\'s agent usage limit is reached. Try again tomorrow.', 429);

    // No per-hour start limit (removed 2026-12-14, owner's call): the plan allowance, the daily token cap and the
    // concurrency caps below still hold.
    if (activeInProject >= config.maxConcurrentPerProject) {
      throw new AgentRunError(RUN_ERROR.PROJECT_BUSY, `This project already has ${config.maxConcurrentPerProject} agent runs in progress. Wait for one to finish or cancel it.`, 409);
    }
    if (activeGlobal >= config.maxConcurrentGlobal) {
      throw new AgentRunError(RUN_ERROR.GLOBAL_BUSY, 'The AI agent is busy. Try again in a few minutes.', 503);
    }

    // Daily spend guard: estimated cost of today's runs (all users) against DAILY_CLAUDE_BUDGET_USD.
    if (cost && cost.dailyBudgetUsd > 0) {
      const spent = spentToday;
      if (spent >= cost.dailyBudgetUsd) {
        log('warn', 'agent_daily_budget_reached', { spentUsd: spent, budgetUsd: cost.dailyBudgetUsd });
        throw new AgentRunError(RUN_ERROR.DAILY_BUDGET, 'The AI agent has reached today\'s usage limit. It will be available again tomorrow.', 429);
      }
    }
    // Per-site spend guard (DAILY_CLAUDE_BUDGET_PER_SITE_USD): only this site is stopped; other sites keep running.
    if (cost && cost.dailyBudgetPerSiteUsd > 0) {
      const spent = spentOnSite;
      if (spent >= cost.dailyBudgetPerSiteUsd) {
        log('warn', 'agent_site_daily_budget_reached', { projectId: String(projectId), spentUsd: spent, budgetUsd: cost.dailyBudgetPerSiteUsd });
        throw new AgentRunError(RUN_ERROR.SITE_DAILY_BUDGET, 'The AI agent has reached today\'s usage limit for this website. It will be available again tomorrow.', 429);
      }
    }

    // A follow-up's plan sees the chat's earlier requests (newest first), so "and last month?" keeps the chat's topic.
    const previousTasks = earlierTasks.map((r) => r.task).filter(Boolean);
    // "Fix with AI" (author & schema): the handoff passes the pages; a follow-up in that chat keeps them.
    const fix = cleanAuthorFix(authorFix) || cleanAuthorFix(earlierFix?.authorFix);
    const plan = cost ? costPlan({ kind, text, ...(fix ? { focus: fix.checkId ? 'schema_type' : 'author_fix' } : {}) }, cost.env, { previousTasks }) : null;
    // Step by step: "start with the first one only" / "do the next one" is one proposal, then the agent asks.
    if (plan?.oneItem) maxProposals = 1;
    const runModel = plan && !cost.keepModel ? plan.model : config.model;
    const limits = {
      maxSteps: plan ? Math.min(plan.maxSteps, config.maxSteps) : config.maxSteps, maxToolCalls: config.maxToolCalls,
      maxOutputTokens: plan ? plan.maxOutputTokens : config.maxOutputTokens,
      runTokenBudget: config.runTokenBudget, runTimeoutMs: config.runTimeoutMs, dailyTokenCapPerUser: config.dailyTokenCapPerUser, maxProposals,
    };
    const newId = new mongoose.Types.ObjectId();
    const run = await Run.create({
      _id: newId, conversationId: chatId || newId,
      projectId: oid(projectId), userId: oid(userId),
      // Weekly Tasks handoff only (server-side caller); never taken from a request body.
      weeklyTaskId: weeklyTaskId && /^[0-9a-f]{24}$/i.test(String(weeklyTaskId)) ? oid(weeklyTaskId) : null,
      authorFix: fix,
      origin: !chatId && origin ? origin : null, // server-side callers only (pluginFixService); the schema bounds every field
      task: { kind, text: kind === 'custom' ? text : null, maxProposals },
      status: 'queued', model: runModel, promptVersion: AGENT_PROMPT_VERSION, limits,
      taskType: plan?.taskType ?? null, costPlan: plan ? { ...plan, model: runModel } : null,
      expiresAt: runExpiry(now()),
    });
    // With cost controls the run is counted (monthly run allowance) only once its first Claude call is made, so a run
    // blocked by the precheck, or one that fails before reaching the model, is not counted.
    if (!cost) await counters.record({ projectId, userId, delta: { runs: 1 }, at: now() });
    emit('status', run.toObject ? run.toObject() : run);
    log('info', 'agent_run_queued', { runId: String(run._id), projectId: String(projectId), kind, model: runModel, taskType: plan?.taskType ?? null });
    const promise = new Promise((resolve) => {
      schedule(() => { execute(String(run._id)).catch((e) => log('error', 'agent_run_crashed', { runId: String(run._id), message: e?.message })).finally(resolve); });
    });
    running.set(String(run._id), promise);
    promise.finally(() => running.delete(String(run._id)));
    return { runId: String(run._id), run };
  }

  /** The chat's earlier runs (created before this one, same project) as model messages. Never throws. */
  async function loadHistory(claimed) {
    const cid = claimed.conversationId ? String(claimed.conversationId) : null;
    if (!cid || cid === String(claimed._id)) return [];
    try {
      const prior = await Run.find({ ...conversationFilter(claimed.projectId, cid), _id: { $ne: claimed._id }, createdAt: { $lt: claimed.createdAt } })
        .sort({ createdAt: -1 }).limit(20).select('task status finalSummary createdAt').lean();
      // An older answer that was only a written-out tool call must not teach the model to do it again.
      const cleaned = prior.reverse().map((r) => (looksLikeTextToolCall(r.finalSummary) ? { ...r, finalSummary: stripTextToolCalls(r.finalSummary) || null } : r));
      return historyMessages(cleaned, { customTextMaxChars: config.customTextMaxChars });
    } catch (e) {
      log('warn', 'agent_run_history_failed', { runId: String(claimed._id), message: e?.message });
      return [];
    }
  }

  // ── execute ───────────────────────────────────────────────────────────────────────────────────────────────────────
  async function execute(runId) {
    const t0 = now();
    const claimed = await Run.findOneAndUpdate(
      { _id: oid(runId), status: 'queued' },
      { $set: { status: 'running', startedAt: t0, lease: { holder, until: new Date(t0.getTime() + config.leaseMs) } } },
      { returnDocument: 'after' },
    ).lean();
    if (!claimed) return; // cancelled before start, or another process took it
    const projectId = String(claimed.projectId); const userId = String(claimed.userId);
    const limits = claimed.limits || {};
    const plan = cost && claimed.costPlan ? claimed.costPlan : null;
    const controller = new AbortController();
    controllers.set(runId, controller);

    let stopReason = null;
    const abortWith = (reason) => { if (!controller.signal.aborted) { stopReason = reason; controller.abort(reason); } };
    const deadline = t0.getTime() + (limits.runTimeoutMs || config.runTimeoutMs);
    const wallTimer = setTimeout(() => abortWith(STOP.WALL_CLOCK), Math.max(0, deadline - now().getTime()));
    wallTimer.unref?.();
    if (claimed.cancelRequested) abortWith(STOP.CANCELLED);

    // Lease renewal; also how a cancel requested through another instance reaches this one.
    const renew = async () => {
      try {
        const doc = await Run.findOneAndUpdate(
          { _id: oid(runId), status: 'running', 'lease.holder': holder },
          { $set: { 'lease.until': new Date(now().getTime() + config.leaseMs) } },
          { returnDocument: 'after', projection: { cancelRequested: 1 } },
        ).lean();
        if (!doc) abortWith(STOP.INTERRUPTED); // the run was closed elsewhere (recovery or cancel): stop working on it
        else if (doc.cancelRequested) abortWith(STOP.CANCELLED);
      } catch (e) { log('warn', 'agent_run_lease_renew_failed', { runId, message: e?.message }); }
    };
    const leaseTimer = setInterval(renew, config.leaseRenewMs);
    leaseTimer.unref?.();

    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const visionUsage = { images: 0, estTokens: 0 }; // alt-text vision: images sent and their estimated input tokens
    let steps = 0; let toolCalls = 0; let stepIndex = 0;
    const proposalIds = []; const draftIds = []; const suggestionIds = [];
    const runView = () => ({ _id: runId, projectId, status: 'running', counters: { steps, toolCalls, ...usage }, proposalIds });

    const saveStep = async (fields) => {
      const index = stepIndex; stepIndex += 1;
      try {
        await Step.create({ runId: oid(runId), projectId: oid(projectId), index, expiresAt: runExpiry(now()), ...fields });
      } catch (e) { log('warn', 'agent_run_step_save_failed', { runId, index, message: e?.message }); }
      emit('step', runView(), { index, type: fields.type, toolName: fields.toolName ?? null, code: fields.resultCode ?? null, isError: fields.isError === true, chars: fields.contentPreview?.length ?? null });
      return index;
    };

    const finish = async (status, reason, extra = {}) => {
      clearTimeout(wallTimer); clearInterval(leaseTimer);
      const at = now();
      const estimate = estimateCostUsd(claimed.model, usage);
      const set = {
        status, stopReason: reason, finishedAt: at, expiresAt: runExpiry(at), lease: { holder: null, until: null },
        // Token counters and costEstimate.usd are $inc'ed per call by src/services/ai/llm.js; only these two are set here.
        'counters.steps': steps, 'counters.toolCalls': toolCalls,
        ...(plan && visionUsage.images ? { 'costPlan.vision': { ...visionUsage } } : {}),
        ...(extra.finalSummary !== undefined ? { finalSummary: trim(extra.finalSummary, 8000) } : {}),
        ...(extra.error ? { error: { code: String(extra.error.code).slice(0, 64), message: String(extra.error.message || '').slice(0, 500) } } : {}),
      };
      // Only the lease holder may close a running run (a recovered or cancelled-elsewhere run is never overwritten).
      const done = await Run.findOneAndUpdate({ _id: oid(runId), status: 'running', 'lease.holder': holder }, { $set: set }, { returnDocument: 'after' }).lean()
        .catch((e) => { log('error', 'agent_run_finish_failed', { runId, message: e?.message }); return null; });
      if (done) emit('status', done);
      log('info', 'agent_run_finished', { runId, projectId, status, stopReason: reason, steps, toolCalls, tokens: totalTokens(usage) });
      if (plan) {
        const todayUsd = await todaySpendUsd().catch(() => null);
        log('info', 'agent_run_cost', {
          runId, model: claimed.model, taskType: plan.taskType, focus: plan.focus, status, steps, toolCalls, ...usage,
          visionImages: visionUsage.images, visionEstImageTokens: visionUsage.estTokens,
          usd: estimate.usd, pricingKnown: estimate.pricingKnown, todayUsd,
        });
      }
      return done;
    };

    const dayTokens = async () => totalTokens(await counters.get('user_day', userId, now()));
    /** The first limit that stops the run before the next model call, or null. (The daily token cap is checked at the start and after every model call.) */
    const limitBeforeModelCall = async () => {
      if (controller.signal.aborted) return stopReason || STOP.CANCELLED;
      if (steps >= (limits.maxSteps || config.maxSteps)) return STOP.MAX_STEPS;
      if (totalTokens(usage) >= (limits.runTokenBudget || config.runTokenBudget)) return STOP.TOKEN_BUDGET;
      if (now().getTime() >= deadline) return STOP.WALL_CLOCK;
      return null;
    };
    const limitBeforeToolCall = () => {
      if (controller.signal.aborted) return stopReason || STOP.CANCELLED;
      if (toolCalls >= (limits.maxToolCalls || config.maxToolCalls)) return STOP.MAX_TOOL_CALLS;
      if (now().getTime() >= deadline) return STOP.WALL_CLOCK;
      return null;
    };
    let partial = ''; // what the owner has seen of the answer being written; kept when they press Stop
    const endFor = (reason) => (reason === STOP.CANCELLED ? finish('cancelled', STOP.CANCELLED, { finalSummary: liveAnswerText(partial).trim() || undefined })
      : reason === STOP.INTERRUPTED ? null
        // Cost controls: a run stopped by its step cap is "Partial", with a note on what is kept.
        : finish('limit_reached', reason, plan && reason === STOP.MAX_STEPS ? { finalSummary: partialSummary(proposalIds.length) } : {}));

    try {
      emit('status', { ...runView(), status: 'running' });
      // Read alongside the context, so the model is asked as soon as possible.
      const historyPromise = loadHistory(claimed); // never throws
      const registryPromise = getRegistry();
      registryPromise.catch(() => {}); // awaited below
      // 1. Server-side context. Nothing in it comes from the model; runId is this run's ObjectId.
      const { project, user } = await loadProjectAndUser(projectId, userId);
      let ctx;
      try {
        // A request that changes nothing may reuse a recent check of the WordPress site (a live one can take seconds).
        ctx = await buildContext({ project, user, runId, reuseSiteCheck: !!plan && !plan.writes });
      } catch (e) {
        await saveStep({ role: 'system', type: 'error', resultCode: 'CONTEXT_ERROR', isError: true, contentPreview: 'The project or user could not be loaded for this run.' });
        return await finish('failed', STOP.CONTEXT, { error: { code: 'CONTEXT_ERROR', message: 'The project or user could not be loaded.' } });
      }
      // Cost controls precheck: a task that needs a connection the project lacks stops here, before any model call.
      if (plan) {
        const blocked = precheck(plan, ctx);
        if (blocked) {
          log('info', 'agent_run_blocked', { runId, projectId, code: blocked.code, taskType: plan.taskType });
          return await finish('blocked', STOP.PRECHECK, { finalSummary: blocked.summary, error: { code: blocked.code, message: blocked.summary.split('\n')[0] } });
        }
      }
      const registry = await registryPromise;
      // Sorted by name: a stable, cacheable prefix. With cost controls, only the task's tools, and a cache breakpoint on
      // the last tool definition (tools are byte-identical on every call of the run).
      let tools = await registry.toAnthropicTools(ctx);
      if (plan) {
        tools = selectTools(tools, plan);
        if (cost?.suggestFirst === true) tools = applySuggestFirst(tools);
        if (tools.length) tools = tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t));
      }
      const sentTools = new Set(tools.map((t) => t.name));
      const thinkingArgs = plan ? requestThinking({ ...plan, model: claimed.model }) : {};
      const refs = plan && claimed.task?.kind === 'custom' ? requestRefs(claimed.task.text) : { pages: [], images: [] };
      const seenCalls = new Set();
      const system = systemBlocks({ cache: true });
      // Earlier turns of this chat (request + final answer only, no tool results), then the new task.
      const history = await historyPromise;
      const messages = [
        ...history,
        { role: 'user', content: [
          { type: 'text', text: taskMessage(claimed.task, { customTextMaxChars: config.customTextMaxChars, followUp: history.length > 0 }) },
          // The project's own address (server data, never model output): requests often name pages by path only.
          ...(plan && siteLine(ctx.project?.mainUrl) ? [{ type: 'text', text: siteLine(ctx.project.mainUrl) }] : []),
          // What Odito can fix, generated from the capability registry (never hard-coded), and which of it this request's tools do.
          ...(plan?.focus !== 'chat' ? [{ type: 'text', text: capabilityText(plan?.tools ?? null) }] : []),
          // Connection facts (server data): questions are answered from saved data even when a connection expired.
          ...(plan ? [{ type: 'text', text: connectionNotes(ctx) }] : []),
          ...(plan?.taskType === 'simple' && plan.focus !== 'chat' ? [{ type: 'text', text: BATCH_HINT }] : []),
        ] },
      ];

      const answer = config.streamAnswers ? createAnswerStream({ send: (part) => emit('text', runView(), part), clean: liveAnswerText }) : null;
      let continuedAfterMaxTokens = false;
      let cutOff = ''; // the text of an answer that hit max_tokens; the next model call continues it
      let retriedTextToolCall = false;

      for (;;) {
        const stop = await limitBeforeModelCall();
        // A limit between a cut-off answer and its continuation: the part already written is kept.
        if (stop && cutOff && ![STOP.CANCELLED, STOP.INTERRUPTED].includes(stop)) return await finish('limit_reached', stop, { finalSummary: stripTextToolCalls(cutOff) || undefined });
        if (stop) return await endFor(stop);

        // Cache breakpoint on the newest user message: each turn reuses the conversation so far.
        const requestMessages = messages.map((m, i) => {
          if (i !== messages.length - 1 || m.role !== 'user' || !Array.isArray(m.content) || !m.content.length) return m;
          const content = m.content.slice();
          content[content.length - 1] = { ...content[content.length - 1], cache_control: { type: 'ephemeral' } };
          return { ...m, content };
        });

        const callStart = Date.now();
        let response;
        const before = cutOff; cutOff = ''; partial = before;
        answer?.begin(steps + 1);
        try {
          response = await llm.create({
            ...(answer ? { onText: (soFar) => { partial = joinContinuation(before, soFar); answer.update(partial); } } : {}),
            model: claimed.model, system, tools, messages: requestMessages, ...thinkingArgs,
            maxTokens: limits.maxOutputTokens || config.maxOutputTokens, signal: controller.signal, deadline,
            requestId: `agent-${runId.slice(-8)}-${steps + 1}`,
            // Central usage log: every attempt of this step is an llm_calls row, and its tokens / cost are $inc'ed
            // onto this run by src/services/ai/llm.js (the run's totals are the sum of its rows).
            llmContext: { runId, userId, projectId, purpose: 'agent:step', step: steps + 1 },
          });
          answer?.flush();
        } catch (error) {
          answer?.drop();
          if (controller.signal.aborted) return await endFor(stopReason || STOP.CANCELLED);
          const code = error instanceof AgentLlmError ? error.code : AGENT_LLM_ERROR.PROVIDER;
          await saveStep({ role: 'system', type: 'error', resultCode: code, isError: true, contentPreview: 'The AI provider call failed.' });
          return await finish('failed', STOP.MODEL_ERROR, { error: { code, message: error instanceof AgentLlmError ? error.message : 'The AI provider call failed.' } });
        }
        const durationMs = Date.now() - callStart;
        steps += 1;
        const u = response?.usage || {};
        const delta = {
          inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0,
          cacheReadTokens: u.cache_read_input_tokens || 0, cacheWriteTokens: u.cache_creation_input_tokens || 0,
        };
        for (const k of Object.keys(delta)) usage[k] += delta[k];
        const counted = cost && steps === 1 ? { ...delta, runs: 1 } : delta; // cost controls: the run counts from its first model call
        const content = Array.isArray(response?.content) ? response.content : [];
        const tokens = { input: delta.inputTokens, output: delta.outputTokens, cacheRead: delta.cacheReadTokens, cacheWrite: delta.cacheWriteTokens };
        const texts = content.filter((b) => b.type === 'text' && b.text).map((b) => b.text);
        const said = joinContinuation(before, texts.join('\n'));
        partial = content.some((b) => b.type === 'tool_use') ? '' : said; // text next to a tool call is a note, not the answer
        // Saved together: the owner already sees this text and waits only for the run to go on or finish.
        const saves = [
          counters.record({ projectId, userId, delta: counted, at: now() }).catch((e) => log('warn', 'agent_usage_record_failed', { runId, message: e?.message })).then(dayTokens),
          Run.updateOne({ _id: oid(runId), 'lease.holder': holder }, { $set: { 'counters.steps': steps, 'counters.toolCalls': toolCalls } }).catch(() => {}),
        ];
        if (texts.length) saves.push(saveStep({ role: 'assistant', type: 'model_text', turn: steps, contentPreview: trim(texts.join('\n')), tokens, durationMs }));
        const toolUses = content.filter((b) => b.type === 'tool_use');
        for (const b of toolUses) {
          saves.push(saveStep({ role: 'assistant', type: 'tool_use', turn: steps, toolUseId: String(b.id).slice(0, 100), toolName: String(b.name).slice(0, 64), toolInput: summarizeInput(b.input) }));
        }
        const [usedToday] = await Promise.all(saves);
        // The assistant turn goes back exactly as received (thinking blocks included, on models that return them).
        messages.push({ role: 'assistant', content });

        // Usage limits after the call: a run that has now used its budget stops before doing more work.
        if (totalTokens(usage) >= (limits.runTokenBudget || config.runTokenBudget)) return await finish('limit_reached', STOP.TOKEN_BUDGET, { finalSummary: stripTextToolCalls(said) || undefined });
        if (usedToday >= (limits.dailyTokenCapPerUser || config.dailyTokenCapPerUser)) return await finish('limit_reached', STOP.DAILY_TOKEN_CAP, { finalSummary: stripTextToolCalls(said) || undefined });

        const reason = response?.stop_reason;
        if (reason === 'end_turn' || reason === 'stop_sequence') {
          if (looksLikeTextToolCall(said)) {
            // The model wrote a tool call as text instead of calling it. Ask once for a real call (or a plain answer).
            if (!retriedTextToolCall) {
              retriedTextToolCall = true;
              log('warn', 'agent_text_tool_call', { runId, step: steps });
              const names = [...sentTools].sort().join(', ') || 'none';
              messages.push({ role: 'user', content: [{ type: 'text', text: `Your last message wrote a tool call as plain text, so nothing ran. Never write tool calls as text. To use a tool, call it with a real tool call. The only tools you have for this request are: ${names}. If none of them gives the answer, reply in plain words.` }] });
              continue;
            }
            return await finish('completed', STOP.END_TURN, { finalSummary: stripTextToolCalls(said) || NO_ANSWER_TEXT });
          }
          return await finish('completed', STOP.END_TURN, { finalSummary: said || null });
        }
        if (reason === 'max_tokens') {
          // A cut-off tool_use cannot be run; plain text that was cut off may continue once.
          if (toolUses.length || continuedAfterMaxTokens) return await finish('limit_reached', STOP.MAX_TOKENS, { finalSummary: stripTextToolCalls(said) || undefined });
          continuedAfterMaxTokens = true;
          cutOff = said;
          messages.push({ role: 'user', content: [{ type: 'text', text: 'Your last message was cut off. Continue briefly from exactly where you stopped. Do not repeat anything you already wrote and do not introduce the continuation.' }] });
          continue;
        }
        if (reason === 'refusal') {
          await saveStep({ role: 'assistant', type: 'error', turn: steps, resultCode: 'MODEL_REFUSAL', isError: true, contentPreview: 'The model declined to continue.' });
          return await finish('failed', STOP.REFUSAL, { error: { code: 'MODEL_REFUSAL', message: 'The model declined to continue this task.' }, finalSummary: stripTextToolCalls(said) || undefined });
        }
        if (reason !== 'tool_use') {
          const unknown = String(reason || 'unknown').slice(0, 40);
          await saveStep({ role: 'assistant', type: 'error', turn: steps, resultCode: 'UNEXPECTED_STOP_REASON', isError: true, contentPreview: `The model stopped with "${unknown}".` });
          return await finish('failed', unknown, { error: { code: 'UNEXPECTED_STOP_REASON', message: `The model stopped with "${unknown}".` } });
        }

        // stop_reason tool_use: every tool_use block, in order, through runTool; one tool_result per tool_use_id.
        const results = [];
        for (const block of toolUses) {
          const halt = limitBeforeToolCall();
          if (halt) return await endFor(halt);
          // Cost controls: the same tool with the same input a second time means the run is going in circles.
          if (plan) {
            const key = stableKey(block.name, block.input);
            if (seenCalls.has(key)) {
              await saveStep({ role: 'system', type: 'error', turn: steps, toolName: String(block.name).slice(0, 64), resultCode: 'REPEATED_TOOL_CALL', isError: true, contentPreview: 'The same tool was asked for again with the same input; the run stopped.' });
              return await finish('limit_reached', STOP.REPEAT_TOOL, { finalSummary: partialSummary(proposalIds.length) });
            }
            seenCalls.add(key);
          }
          const started = Date.now();
          // A registered tool this run was not given: a clear error result for the model, never a crash or a call.
          let result = registry.has?.(block.name) && !sentTools.has(block.name)
            ? { isError: true, code: 'TOOL_NOT_AVAILABLE', content: JSON.stringify({ error: { code: 'TOOL_NOT_AVAILABLE', message: 'This tool is not available for this task. Use only the tools you were given.', retryable: false } }) }
            : await registry.runTool(ctx, block.name, block.input);
          if (plan) result = trimToolResult(block.name, result, { focus: plan.focus, refs, maxChars: cost.maxToolResultChars });
          toolCalls += 1;
          await counters.record({ projectId, userId, delta: { toolCalls: 1 }, at: now() }).catch(() => {});
          await saveStep({
            role: 'user', type: 'tool_result', turn: steps, toolUseId: String(block.id).slice(0, 100), toolName: String(block.name).slice(0, 64),
            resultCode: result.code, isError: result.isError, contentPreview: trim(result.content), durationMs: Date.now() - started,
          });
          if (!result.isError) collectOutputs(block.name, result.content, { proposalIds, draftIds, suggestionIds, runId, projectId });
          // Alt-text vision: the named images themselves go back with read_page_seo's result (text first, then images).
          let toolContent = result.content;
          if (plan && vision && plan.focus === 'alt' && block.name === 'read_page_seo' && !result.isError) {
            const v = await vision.imageBlocks(ctx, result.content).catch(() => null);
            if (v?.blocks?.length) {
              toolContent = [{ type: 'text', text: result.content }, ...v.blocks];
              visionUsage.images += v.images; visionUsage.estTokens += v.estTokens;
            }
            log('info', 'agent_alt_vision', { runId, images: v?.images || 0, estImageTokens: v?.estTokens || 0, skipped: (v?.skipped || []).map((x) => x.reason) });
          }
          results.push({ type: 'tool_result', tool_use_id: block.id, content: toolContent, ...(result.isError ? { is_error: true } : {}) });
        }
        messages.push({ role: 'user', content: results });
        if (proposalIds.length || draftIds.length || suggestionIds.length) {
          await Run.updateOne({ _id: oid(runId), 'lease.holder': holder }, { $addToSet: { proposalIds: { $each: proposalIds.map(oid) }, draftIds: { $each: draftIds.map(oid) } }, $set: { 'counters.steps': steps, 'counters.toolCalls': toolCalls, 'counters.suggestions': suggestionIds.length } }).catch(() => {});
        }
      }
    } catch (error) {
      log('error', 'agent_run_failed', { runId, message: error?.message });
      if (controller.signal.aborted) return endFor(stopReason || STOP.CANCELLED);
      await saveStep({ role: 'system', type: 'error', resultCode: 'INTERNAL_ERROR', isError: true, contentPreview: 'The run failed unexpectedly.' }).catch(() => {});
      return finish('failed', STOP.INTERNAL, { error: { code: 'INTERNAL_ERROR', message: 'The run failed unexpectedly.' } });
    } finally {
      clearTimeout(wallTimer); clearInterval(leaseTimer);
      controllers.delete(runId);
    }

    /** Proposal and draft ids from a successful propose/draft tool result (JSON content). */
    function collectOutputs(tool, content, acc) {
      let parsed;
      try { parsed = JSON.parse(content); } catch { return; }
      if (tool.startsWith('propose_') && typeof parsed?.changeId === 'string' && /^[0-9a-f]{24}$/i.test(parsed.changeId)) {
        if (!acc.proposalIds.includes(parsed.changeId)) acc.proposalIds.push(parsed.changeId);
        emit('proposal', { _id: acc.runId, projectId: acc.projectId }, { changeId: parsed.changeId, tool, page: parsed.pageUrl, field: parsed.field });
      }
      if (tool === 'suggest_change' && typeof parsed?.suggestionId === 'string' && /^[0-9a-f]{24}$/i.test(parsed.suggestionId) && !acc.suggestionIds.includes(parsed.suggestionId)) acc.suggestionIds.push(parsed.suggestionId);
      if (tool === 'draft_review_reply' && typeof parsed?.draftId === 'string' && /^[0-9a-f]{24}$/i.test(parsed.draftId) && !acc.draftIds.includes(parsed.draftId)) acc.draftIds.push(parsed.draftId);
    }
  }

  // ── cancel ────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function cancel({ projectId, runId }) {
    if (!mongoose.isValidObjectId(runId)) return null;
    const run = await Run.findOne({ _id: oid(runId), projectId: oid(projectId) }).lean();
    if (!run) return null;
    if (run.status === 'queued') {
      const at = now();
      const done = await Run.findOneAndUpdate(
        { _id: run._id, status: 'queued' },
        { $set: { status: 'cancelled', stopReason: STOP.CANCELLED, cancelRequested: true, finishedAt: at, expiresAt: runExpiry(at) } },
        { returnDocument: 'after' },
      ).lean();
      if (done) { emit('status', done); return { outcome: 'cancelled', run: done }; }
      return cancel({ projectId, runId }); // it just started: cancel the running run instead
    }
    if (run.status !== 'running') return { outcome: 'not_active', run };
    await Run.updateOne({ _id: run._id, status: 'running' }, { $set: { cancelRequested: true } });
    const controller = controllers.get(String(run._id));
    if (controller) {
      controller.abort(STOP.CANCELLED);
      await running.get(String(run._id))?.catch?.(() => {});
    }
    const after = await Run.findById(run._id).lean();
    return { outcome: after?.status === 'cancelled' ? 'cancelled' : 'cancel_requested', run: after };
  }

  // ── recovery ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Marks every run whose lease has expired (running) or that never started within a lease period (queued, its process
   * died before scheduling it) as "interrupted". Never resumes a run and never calls the model or a tool.
   */
  async function recoverInterrupted() {
    const t = now();
    const staleQueued = new Date(t.getTime() - Math.max(config.leaseMs, 5 * 60 * 1000));
    const candidates = await Run.find({
      $or: [
        { status: 'running', 'lease.until': { $lt: t } },
        { status: 'queued', createdAt: { $lt: staleQueued } },
      ],
    }, { _id: 1, status: 1, 'lease.holder': 1 }).limit(200).lean();
    let count = 0;
    for (const c of candidates) {
      if (controllers.has(String(c._id))) continue; // alive here
      const filter = c.status === 'running' ? { _id: c._id, status: 'running', 'lease.until': { $lt: t } } : { _id: c._id, status: 'queued' };
      const done = await Run.findOneAndUpdate(filter, { $set: {
        status: 'interrupted', stopReason: STOP.INTERRUPTED, finishedAt: t, expiresAt: runExpiry(t), lease: { holder: null, until: null },
        error: { code: 'RUN_INTERRUPTED', message: 'The run was interrupted (server restart or crash) and did not finish. Its proposals so far are kept; start a new run to continue.' },
      } }, { returnDocument: 'after' }).lean();
      if (done) { count += 1; emit('status', done); log('warn', 'agent_run_interrupted', { runId: String(done._id), projectId: String(done.projectId) }); }
    }
    return count;
  }

  /** Waits for a run executing in this process (tests, graceful shutdown). */
  const waitFor = (runId) => running.get(String(runId)) || Promise.resolve();

  return Object.freeze({ startRun, cancel, recoverInterrupted, waitFor, _execute: execute, isRunningHere: (id) => controllers.has(String(id)) });
}

// ── default runner ──────────────────────────────────────────────────────────────────────────────────────────────────
let defaultRunner = null;
/**
 * The model the default runner uses: the real Claude client, or — ONLY when AGENT_FAKE_LLM=true and NODE_ENV is not
 * "production" — the scripted dev fake (llm/fakeAgentLlm.js). In production the flag is ignored (and logged).
 */
export async function chooseAgentLlm(env = process.env, { log = () => {}, maxModelAttempts } = {}) {
  const { isFakeLlmEnabled, createFakeAgentLlm, FAKE_MODEL_NAME } = await import('../llm/fakeAgentLlm.js');
  if (isFakeLlmEnabled(env)) {
    log('warn', 'agent_fake_llm_enabled', { message: 'AGENT_FAKE_LLM=true: agent runs use the scripted dev fake, not Claude.' });
    return { llm: createFakeAgentLlm({ env }), model: FAKE_MODEL_NAME, fake: true };
  }
  if (env.AGENT_FAKE_LLM === 'true') log('error', 'agent_fake_llm_refused', { message: 'AGENT_FAKE_LLM is ignored in production.' });
  const { getAgentLlm } = await import('../llm/agentLlm.js');
  return { llm: getAgentLlm(maxModelAttempts), model: null, fake: false };
}

export async function getAgentRunner() {
  if (defaultRunner) return defaultRunner;
  const [{ getToolRegistry }, { getUsageCounterService }, { LoggerUtil }] = await Promise.all([
    import('../tools/registry.js'),
    import('./usageCounterService.js'),
    import('../../../utils/LoggerUtil.js'),
  ]);
  const log = (level, event, data) => LoggerUtil[level]?.(event, data);
  const base = agentRunConfig();
  const chosen = await chooseAgentLlm(process.env, { log, maxModelAttempts: base.maxModelAttempts });
  const config = chosen.fake ? Object.freeze({ ...base, model: chosen.model }) : base;
  const costCfg = costControlsConfig(process.env);
  const cost = costCfg.enabled ? Object.freeze({ ...costCfg, env: process.env, keepModel: chosen.fake }) : null;
  const vision = cost && costCfg.altTextVision ? (await import('../tools/altVision.js')).createAltVision() : null;
  defaultRunner = createAgentRunner({
    llm: chosen.llm,
    getRegistry: getToolRegistry,
    counters: getUsageCounterService(),
    config,
    cost,
    vision,
    log: (level, event, data) => LoggerUtil[level]?.(event, data),
  });
  return defaultRunner;
}
export const __setAgentRunnerForTests = (runner) => { defaultRunner = runner; };

export default { createAgentRunner, getAgentRunner, AgentRunError, RUN_ERROR, STOP };
