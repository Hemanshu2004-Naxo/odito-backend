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
import { AGENT_LLM_ERROR, AgentLlmError } from '../llm/agentLlm.js';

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
});

export class AgentRunError extends Error {
  constructor(code, message, statusCode = 400, details = null) { super(message); this.name = 'AgentRunError'; this.code = code; this.statusCode = statusCode; this.details = details; }
}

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
} = {}) {
  const controllers = new Map(); // runId -> AbortController (runs executing in THIS process)
  const running = new Map();     // runId -> Promise

  const allowanceOf = async (planId) => (getAllowance || (await import('../../../config/plans.js')).getAgentAllowance)(planId);

  // ── start ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function startRun({ projectId, userId, planId = null, task, conversationId = null }) {
    if (!config.runsEnabled) throw new AgentRunError(RUN_ERROR.DISABLED, 'Agent runs are turned off.', 503);
    if (!llm.isAvailable()) throw new AgentRunError(RUN_ERROR.NOT_CONFIGURED, 'The AI provider is not configured.', 503);
    const kind = task?.kind;
    if (kind !== 'fix_issues' && kind !== 'custom') throw new AgentRunError(RUN_ERROR.INVALID_TASK, 'kind must be "fix_issues" or "custom".');
    const text = kind === 'custom' ? cleanCustomText(task.text, config.customTextMaxChars) : null;
    if (kind === 'custom' && text.length < 5) throw new AgentRunError(RUN_ERROR.INVALID_TASK, 'A custom task needs a description (5-1000 characters).');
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
      const inChat = conversationFilter(projectId, conversationId);
      if (!await Run.exists(inChat)) throw new AgentRunError(RUN_ERROR.CONVERSATION_NOT_FOUND, 'This chat was not found. Start a new chat.', 404);
      if (await Run.exists({ ...inChat, status: { $in: ACTIVE_RUN_STATUSES } })) {
        throw new AgentRunError(RUN_ERROR.CONVERSATION_BUSY, 'odito is still working on the last message in this chat. Wait for it to finish or stop it.', 409);
      }
      chatId = oid(conversationId);
    }

    // Plan allowance (config/plans.js; null = unlimited), counted from agent_usage_counters.
    const allowance = await allowanceOf(planId);
    if (!allowance.allowed) throw new AgentRunError(RUN_ERROR.PLAN_NOT_ALLOWED, 'Your plan does not include the AI SEO agent.', 403);
    if (Number.isInteger(allowance.monthlyRuns) || Number.isInteger(allowance.monthlyTokens)) {
      const month = await counters.get('user_month', userId, now());
      if (Number.isInteger(allowance.monthlyRuns) && (month?.runs || 0) >= allowance.monthlyRuns) throw new AgentRunError(RUN_ERROR.PLAN_LIMIT, 'Your plan\'s monthly agent runs are used up.', 429, { limit: 'monthly_runs' });
      if (Number.isInteger(allowance.monthlyTokens) && totalTokens(month) >= allowance.monthlyTokens) throw new AgentRunError(RUN_ERROR.PLAN_LIMIT, 'Your plan\'s monthly agent usage is used up.', 429, { limit: 'monthly_tokens' });
    }
    const day = await counters.get('user_day', userId, now());
    if (totalTokens(day) >= config.dailyTokenCapPerUser) throw new AgentRunError(RUN_ERROR.DAILY_TOKEN_CAP, 'Today\'s agent usage limit is reached. Try again tomorrow.', 429);

    const hourAgo = new Date(now().getTime() - 60 * 60 * 1000);
    if (await Run.countDocuments({ userId: oid(userId), createdAt: { $gte: hourAgo } }) >= config.runStartsPerUserPerHour) {
      throw new AgentRunError(RUN_ERROR.RATE_LIMITED, 'Too many agent runs started in the last hour. Try again later.', 429);
    }
    if (await Run.countDocuments({ projectId: oid(projectId), status: { $in: ACTIVE_RUN_STATUSES } }) >= config.maxConcurrentPerProject) {
      throw new AgentRunError(RUN_ERROR.PROJECT_BUSY, `This project already has ${config.maxConcurrentPerProject} agent runs in progress. Wait for one to finish or cancel it.`, 409);
    }
    if (await Run.countDocuments({ status: { $in: ACTIVE_RUN_STATUSES } }) >= config.maxConcurrentGlobal) {
      throw new AgentRunError(RUN_ERROR.GLOBAL_BUSY, 'The AI agent is busy. Try again in a few minutes.', 503);
    }

    const limits = {
      maxSteps: config.maxSteps, maxToolCalls: config.maxToolCalls, maxOutputTokens: config.maxOutputTokens,
      runTokenBudget: config.runTokenBudget, runTimeoutMs: config.runTimeoutMs, dailyTokenCapPerUser: config.dailyTokenCapPerUser, maxProposals,
    };
    const newId = new mongoose.Types.ObjectId();
    const run = await Run.create({
      _id: newId, conversationId: chatId || newId,
      projectId: oid(projectId), userId: oid(userId),
      task: { kind, text: kind === 'custom' ? text : null, maxProposals },
      status: 'queued', model: config.model, promptVersion: AGENT_PROMPT_VERSION, limits,
      expiresAt: runExpiry(now()),
    });
    await counters.record({ projectId, userId, delta: { runs: 1 }, at: now() });
    emit('status', run.toObject ? run.toObject() : run);
    log('info', 'agent_run_queued', { runId: String(run._id), projectId: String(projectId), kind });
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
      return historyMessages(prior.reverse(), { customTextMaxChars: config.customTextMaxChars });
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
      { new: true },
    ).lean();
    if (!claimed) return; // cancelled before start, or another process took it
    const projectId = String(claimed.projectId); const userId = String(claimed.userId);
    const limits = claimed.limits || {};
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
          { new: true, projection: { cancelRequested: 1 } },
        ).lean();
        if (!doc) abortWith(STOP.INTERRUPTED); // the run was closed elsewhere (recovery or cancel): stop working on it
        else if (doc.cancelRequested) abortWith(STOP.CANCELLED);
      } catch (e) { log('warn', 'agent_run_lease_renew_failed', { runId, message: e?.message }); }
    };
    const leaseTimer = setInterval(renew, config.leaseRenewMs);
    leaseTimer.unref?.();

    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let steps = 0; let toolCalls = 0; let stepIndex = 0;
    const proposalIds = []; const draftIds = [];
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
      const cost = estimateCostUsd(claimed.model, usage);
      const set = {
        status, stopReason: reason, finishedAt: at, expiresAt: runExpiry(at), lease: { holder: null, until: null },
        counters: { steps, toolCalls, ...usage }, costEstimate: cost,
        ...(extra.finalSummary !== undefined ? { finalSummary: trim(extra.finalSummary, 8000) } : {}),
        ...(extra.error ? { error: { code: String(extra.error.code).slice(0, 64), message: String(extra.error.message || '').slice(0, 500) } } : {}),
      };
      // Only the lease holder may close a running run (a recovered or cancelled-elsewhere run is never overwritten).
      const done = await Run.findOneAndUpdate({ _id: oid(runId), status: 'running', 'lease.holder': holder }, { $set: set }, { new: true }).lean()
        .catch((e) => { log('error', 'agent_run_finish_failed', { runId, message: e?.message }); return null; });
      if (done) emit('status', done);
      log('info', 'agent_run_finished', { runId, projectId, status, stopReason: reason, steps, toolCalls, tokens: totalTokens(usage) });
      return done;
    };

    const dayTokens = async () => totalTokens(await counters.get('user_day', userId, now()));
    /** The first limit that stops the run before the next model call, or null. */
    const limitBeforeModelCall = async () => {
      if (controller.signal.aborted) return stopReason || STOP.CANCELLED;
      if (steps >= (limits.maxSteps || config.maxSteps)) return STOP.MAX_STEPS;
      if (totalTokens(usage) >= (limits.runTokenBudget || config.runTokenBudget)) return STOP.TOKEN_BUDGET;
      if (await dayTokens() >= (limits.dailyTokenCapPerUser || config.dailyTokenCapPerUser)) return STOP.DAILY_TOKEN_CAP;
      if (now().getTime() >= deadline) return STOP.WALL_CLOCK;
      return null;
    };
    const limitBeforeToolCall = () => {
      if (controller.signal.aborted) return stopReason || STOP.CANCELLED;
      if (toolCalls >= (limits.maxToolCalls || config.maxToolCalls)) return STOP.MAX_TOOL_CALLS;
      if (now().getTime() >= deadline) return STOP.WALL_CLOCK;
      return null;
    };
    const endFor = (reason) => (reason === STOP.CANCELLED ? finish('cancelled', STOP.CANCELLED)
      : reason === STOP.INTERRUPTED ? null
        : finish('limit_reached', reason));

    try {
      emit('status', { ...runView(), status: 'running' });
      // 1. Server-side context. Nothing in it comes from the model; runId is this run's ObjectId.
      const { project, user } = await loadProjectAndUser(projectId, userId);
      let ctx;
      try {
        ctx = await buildContext({ project, user, runId });
      } catch (e) {
        await saveStep({ role: 'system', type: 'error', resultCode: 'CONTEXT_ERROR', isError: true, contentPreview: 'The project or user could not be loaded for this run.' });
        return await finish('failed', STOP.CONTEXT, { error: { code: 'CONTEXT_ERROR', message: 'The project or user could not be loaded.' } });
      }
      const registry = await getRegistry();
      const tools = await registry.toAnthropicTools(ctx); // sorted by name: a stable, cacheable prefix
      const system = systemBlocks({ cache: true });
      // Earlier turns of this chat (request + final answer only, no tool results), then the new task.
      const history = await loadHistory(claimed);
      const messages = [
        ...history,
        { role: 'user', content: [{ type: 'text', text: taskMessage(claimed.task, { customTextMaxChars: config.customTextMaxChars, followUp: history.length > 0 }) }] },
      ];
      let continuedAfterMaxTokens = false;

      for (;;) {
        const stop = await limitBeforeModelCall();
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
        try {
          response = await llm.create({
            model: claimed.model, system, tools, messages: requestMessages,
            maxTokens: limits.maxOutputTokens || config.maxOutputTokens, signal: controller.signal, deadline,
            requestId: `agent-${runId.slice(-8)}-${steps + 1}`,
          });
        } catch (error) {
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
        await counters.record({ projectId, userId, delta, at: now() }).catch((e) => log('warn', 'agent_usage_record_failed', { runId, message: e?.message }));
        await Run.updateOne({ _id: oid(runId), 'lease.holder': holder }, { $set: { counters: { steps, toolCalls, ...usage }, costEstimate: estimateCostUsd(claimed.model, usage) } }).catch(() => {});

        const content = Array.isArray(response?.content) ? response.content : [];
        const tokens = { input: delta.inputTokens, output: delta.outputTokens, cacheRead: delta.cacheReadTokens, cacheWrite: delta.cacheWriteTokens };
        const texts = content.filter((b) => b.type === 'text' && b.text).map((b) => b.text);
        if (texts.length) await saveStep({ role: 'assistant', type: 'model_text', turn: steps, contentPreview: trim(texts.join('\n')), tokens, durationMs });
        const toolUses = content.filter((b) => b.type === 'tool_use');
        for (const b of toolUses) {
          await saveStep({ role: 'assistant', type: 'tool_use', turn: steps, toolUseId: String(b.id).slice(0, 100), toolName: String(b.name).slice(0, 64), toolInput: summarizeInput(b.input) });
        }
        // The assistant turn goes back exactly as received (thinking blocks included, on models that return them).
        messages.push({ role: 'assistant', content });

        // Usage limits after the call: a run that has now used its budget stops before doing more work.
        if (totalTokens(usage) >= (limits.runTokenBudget || config.runTokenBudget)) return await finish('limit_reached', STOP.TOKEN_BUDGET, { finalSummary: texts.join('\n') || undefined });
        if (await dayTokens() >= (limits.dailyTokenCapPerUser || config.dailyTokenCapPerUser)) return await finish('limit_reached', STOP.DAILY_TOKEN_CAP, { finalSummary: texts.join('\n') || undefined });

        const reason = response?.stop_reason;
        if (reason === 'end_turn' || reason === 'stop_sequence') {
          return await finish('completed', STOP.END_TURN, { finalSummary: texts.join('\n') || null });
        }
        if (reason === 'max_tokens') {
          // A cut-off tool_use cannot be run; plain text that was cut off may continue once.
          if (toolUses.length || continuedAfterMaxTokens) return await finish('limit_reached', STOP.MAX_TOKENS, { finalSummary: texts.join('\n') || undefined });
          continuedAfterMaxTokens = true;
          messages.push({ role: 'user', content: [{ type: 'text', text: 'Your last message was cut off. Continue briefly from where you stopped.' }] });
          continue;
        }
        if (reason === 'refusal') {
          await saveStep({ role: 'assistant', type: 'error', turn: steps, resultCode: 'MODEL_REFUSAL', isError: true, contentPreview: 'The model declined to continue.' });
          return await finish('failed', STOP.REFUSAL, { error: { code: 'MODEL_REFUSAL', message: 'The model declined to continue this task.' }, finalSummary: texts.join('\n') || undefined });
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
          const started = Date.now();
          const result = await registry.runTool(ctx, block.name, block.input);
          toolCalls += 1;
          await counters.record({ projectId, userId, delta: { toolCalls: 1 }, at: now() }).catch(() => {});
          await saveStep({
            role: 'user', type: 'tool_result', turn: steps, toolUseId: String(block.id).slice(0, 100), toolName: String(block.name).slice(0, 64),
            resultCode: result.code, isError: result.isError, contentPreview: trim(result.content), durationMs: Date.now() - started,
          });
          if (!result.isError) collectOutputs(block.name, result.content, { proposalIds, draftIds, runId, projectId });
          results.push({ type: 'tool_result', tool_use_id: block.id, content: result.content, ...(result.isError ? { is_error: true } : {}) });
        }
        messages.push({ role: 'user', content: results });
        if (proposalIds.length || draftIds.length) {
          await Run.updateOne({ _id: oid(runId), 'lease.holder': holder }, { $addToSet: { proposalIds: { $each: proposalIds.map(oid) }, draftIds: { $each: draftIds.map(oid) } }, $set: { counters: { steps, toolCalls, ...usage } } }).catch(() => {});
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
        { new: true },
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
      } }, { new: true }).lean();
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
  defaultRunner = createAgentRunner({
    llm: chosen.llm,
    getRegistry: getToolRegistry,
    counters: getUsageCounterService(),
    config,
    log: (level, event, data) => LoggerUtil[level]?.(event, data),
  });
  return defaultRunner;
}
export const __setAgentRunnerForTests = (runner) => { defaultRunner = runner; };

export default { createAgentRunner, getAgentRunner, AgentRunError, RUN_ERROR, STOP };
