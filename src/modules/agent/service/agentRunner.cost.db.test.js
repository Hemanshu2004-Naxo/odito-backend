import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentRun from '../model/AgentRun.js';
import AgentRunStep from '../model/AgentRunStep.js';
import AgentUsageCounter from '../model/AgentUsageCounter.js';
import AgentChange from '../model/AgentChange.js';
import AgentToolCall from '../model/AgentToolCall.js';
import { createHarness, toolUse, text, reply } from '../testSupport/agentRunHarness.js';
import { costControlsConfig } from '../costControls.js';
import { createAuthorFixTools } from '../tools/definitions/authorFixTools.js';

// The agent loop WITH cost controls: a SCRIPTED fake Anthropic client and a throwaway local MongoDB (random name,
// dropped at the end). No network, no real model call.
dotenv.config();
const DB_NAME = `odito_agentcost_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([AgentRun.init(), AgentRunStep.init(), AgentUsageCounter.init(), AgentChange.init(), AgentToolCall.init()]);
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');

/** Cost controls on, budget guard off unless a test sets one. */
const cost = (env = {}) => Object.freeze({ ...costControlsConfig({ DAILY_CLAUDE_BUDGET_USD: '0', DAILY_CLAUDE_BUDGET_PER_SITE_USD: '0', ...env }), env });
const ALT = 'Please help me add alt text to this image:\n• hero.webp (on /about)\n\nLook at each page and write a short, plain description of what each image shows, then propose it so I can approve it before anything changes. Only change this one.';
const altTask = { kind: 'custom', text: ALT };
const finished = async (h, runId) => { await h.runner.waitFor(runId); return AgentRun.findById(runId).lean(); };
const lastToolResults = (req) => (req.messages.at(-1)?.content || []).filter((b) => b.type === 'tool_result');

describe('precheck', () => {
  test('Bridge older than 1.5.0: the run is "blocked" with fix steps and Claude is never called', async (t) => {
    if (skip(t)) return;
    const h = createHarness({
      cost: cost(),
      connections: { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.4.2' }, searchConsole: { connected: false }, businessProfile: { connected: false } },
      script: [() => { throw new Error('the model must not be called'); }],
    });
    const { runId } = await h.start(altTask);
    const run = await finished(h, runId);
    assert.equal(h.modelCalls, 0);
    assert.equal(run.status, 'blocked');
    assert.equal(run.stopReason, 'precheck');
    assert.match(run.finalSummary, /older version of the Odito plugin/);
    assert.match(run.finalSummary, /then run this again\.$/);
    assert.equal(run.error.code, 'BRIDGE_TOO_OLD');
    assert.equal(run.counters.steps, 0); assert.equal(run.costEstimate.usd, 0);
  });
  test('WordPress not connected blocks a fix task, but not a question', async (t) => {
    if (skip(t)) return;
    const connections = { wordpress: { connected: false }, searchConsole: { connected: false }, businessProfile: { connected: false } };
    const h = createHarness({ cost: cost(), connections, script: [() => reply([text('Your issues are mostly missing alt text.')], 'end_turn')] });
    const blocked = await finished(h, (await h.start(altTask)).runId);
    assert.equal(blocked.status, 'blocked'); assert.equal(blocked.error.code, 'WORDPRESS_NOT_CONNECTED'); assert.equal(h.modelCalls, 0);
    const asked = await finished(h, (await h.start({ kind: 'custom', text: 'Which pages have the most issues? Just tell me.' })).runId);
    assert.equal(asked.status, 'completed'); assert.equal(h.modelCalls, 1);
  });
  test('the Google Analytics question from run 6b10050858567b18ca5bd954 is never blocked on WordPress', async (t) => {
    if (skip(t)) return;
    const ga = { kind: 'custom', text: 'how is my google analytics loosk like' };
    // Nothing connected (GA4 expired, no WordPress): still answered from saved data; the model is told the facts.
    const noGa = createHarness({ cost: cost(), connections: { wordpress: { connected: false }, searchConsole: { connected: false }, analytics: { connected: false }, businessProfile: { connected: false } }, script: [() => reply([text('From the data Odito saved on 26 Nov: 1,707 users.')], 'end_turn')] });
    const offRun = await finished(noGa, (await noGa.start(ga)).runId);
    assert.equal(offRun.status, 'completed'); assert.equal(noGa.modelCalls, 1);
    const userText = noGa.requests[0].messages.at(-1).content.map((b) => b.text || '').join('\n');
    assert.match(userText, /Google Analytics not connected or expired/); assert.match(userText, /never stops a question/);
    // GA4 connected, WordPress not: the question is answered, with the data tools.
    const withGa = createHarness({ cost: cost(), connections: { wordpress: { connected: false }, searchConsole: { connected: false }, analytics: { connected: true }, businessProfile: { connected: false } }, script: [() => reply([text('Users were 1,204 in the last 30 days.')], 'end_turn')] });
    const answered = await finished(withGa, (await withGa.start(ga)).runId);
    assert.equal(answered.status, 'completed'); assert.equal(withGa.modelCalls, 1);
    // The data focus: read tools only (the harness registry has no dataset tools; production adds them).
    const sent = withGa.requests[0].tools.map((x) => x.name);
    assert.ok(sent.length > 0 && sent.every((n) => !n.startsWith('propose_')), sent.join(', '));
  });
  test('step by step: a several-page request and each "Yes, do the next one" run are capped at ONE proposal', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [() => reply([text('Suggested one. 9 more pages left. Shall I do the next one: /p1?')], 'end_turn'), () => reply([text('Done /p1. 8 more left. Shall I do the next one?')], 'end_turn')] });
    const pages = Array.from({ length: 10 }, (_, i) => `• /p${i}`).join('\n');
    const ask = `Please help me fix the meta descriptions of these 10 pages:\n${pages}\n\nRead each page and suggest a meta description, then propose it so I can approve it before anything changes. Only change these. Start with the first one only. Then tell me how many are left and ask me before doing the next one.`;
    const first = await finished(h, (await h.start({ kind: 'custom', text: ask, maxProposals: 10 })).runId);
    assert.equal(first.limits.maxProposals, 1); assert.equal(first.costPlan.taskType, 'simple');
    const { runId } = await h.runner.startRun({ projectId: h.projectId, userId: h.userId, planId: h.user.subscription.plan, task: { kind: 'custom', text: 'Yes, do the next one.', maxProposals: 3 }, conversationId: String(first.conversationId) });
    const next = await finished(h, runId);
    assert.equal(next.limits.maxProposals, 1); assert.equal(next.costPlan.focus, 'meta'); assert.equal(next.status, 'completed');
  });
  test('a vague follow-up in a Google Analytics chat keeps the GA topic (stored plan focus data, GA4 check)', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), connections: { wordpress: { connected: false }, searchConsole: { connected: false }, analytics: { connected: true }, businessProfile: { connected: false } }, script: [() => reply([text('Users: 1,707.')], 'end_turn'), () => reply([text('Paid Social brought the most.')], 'end_turn')] });
    const first = await finished(h, (await h.start({ kind: 'custom', text: 'how is my google analytics loosk like' })).runId);
    const { runId } = await h.runner.startRun({ projectId: h.projectId, userId: h.userId, planId: h.user.subscription.plan, task: { kind: 'custom', text: 'which channel is the best one?' }, conversationId: String(first.conversationId) });
    const next = await finished(h, runId);
    assert.equal(next.status, 'completed'); assert.equal(String(next.conversationId), String(first.conversationId));
    assert.equal(next.costPlan.focus, 'data'); assert.equal(next.costPlan.needsAnalytics, true); assert.equal(next.costPlan.writes, false);
  });
});

describe('model, thinking, tools and caching per task type', () => {
  test('simple alt-text task: Haiku 5.5, thinking disabled, 1500 max_tokens, 3 tools, cache on the last tool', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [() => reply([text('Done.')], 'end_turn')] });
    const run = await finished(h, (await h.start(altTask)).runId);
    const req = h.requests[0];
    assert.equal(req.model, 'claude-haiku-5-5');
    assert.deepEqual(req.thinking, { type: 'disabled' }); assert.equal(req.outputConfig, undefined);
    assert.equal(req.maxTokens, 1500);
    assert.deepEqual(req.tools.map((x) => x.name), ['propose_image_alt', 'read_crawled_page', 'read_issues', 'read_page_seo']);
    assert.deepEqual(req.tools.at(-1).cache_control, { type: 'ephemeral' });
    assert.equal(req.tools.filter((x) => x.cache_control).length, 1);
    assert.ok(req.system.at(-1).cache_control, 'the system prompt keeps its cache breakpoint');
    assert.equal(run.taskType, 'simple'); assert.equal(run.model, 'claude-haiku-5-5');
    assert.equal(run.costPlan.focus, 'alt'); assert.equal(run.limits.maxSteps, 4);
  });
  test('fix_issues: Haiku 5.5, adaptive thinking at low effort, 3500 max_tokens, every available tool', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [() => reply([text('Nothing to fix.')], 'end_turn')] });
    const run = await finished(h, (await h.start({ kind: 'fix_issues', maxProposals: 2 })).runId);
    const req = h.requests[0];
    assert.equal(req.model, 'claude-haiku-5-5');
    assert.deepEqual(req.thinking, { type: 'adaptive' }); assert.deepEqual(req.outputConfig, { effort: 'low' });
    assert.equal(req.maxTokens, 3500);
    const all = (await h.registry.toAnthropicTools({ projectId: h.projectId, userId: h.userId, runId: 'x', connections: { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' }, searchConsole: { connected: false }, businessProfile: { connected: false } } }).catch(() => null));
    if (all) assert.equal(req.tools.length, all.length);
    assert.equal(run.taskType, 'standard');
  });
  test('tools and system are byte-identical on every call of a run', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' })]),
      () => reply([text('Done.')], 'end_turn'),
    ] });
    await finished(h, (await h.start(altTask)).runId);
    assert.equal(h.requests.length, 2);
    assert.equal(JSON.stringify(h.requests[0].tools), JSON.stringify(h.requests[1].tools));
    assert.equal(JSON.stringify(h.requests[0].system), JSON.stringify(h.requests[1].system));
  });
  test('without cost controls nothing changes: the configured model, no thinking fields, no tool cache breakpoint', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ script: [() => reply([text('Done.')], 'end_turn')] });
    const run = await finished(h, (await h.start(altTask)).runId);
    const req = h.requests[0];
    assert.equal(req.thinking, undefined); assert.equal(req.tools.some((x) => x.cache_control), false);
    assert.equal(run.taskType, null); assert.equal(run.costPlan, null);
  });
});

describe('tool calls', () => {
  test('a tool the run was not given gets a TOOL_NOT_AVAILABLE error result and the run goes on', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [
      () => reply([toolUse('propose_meta_title', { pageUrl: 'https://shop.example/about', value: 'A new title for the about page', reason: 'Because it is better for search.' })]),
      () => reply([text('I can only change alt text here.')], 'end_turn'),
    ] });
    const run = await finished(h, (await h.start(altTask)).runId);
    const [res] = lastToolResults(h.requests[1]);
    assert.equal(res.is_error, true);
    assert.equal(JSON.parse(res.content).error.code, 'TOOL_NOT_AVAILABLE');
    assert.equal(h.writes().length, 0); assert.equal(run.status, 'completed');
  });
  test('the same tool with the same input twice stops the run as Partial (repeat_tool_call)', async (t) => {
    if (skip(t)) return;
    const same = () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' })]);
    const h = createHarness({ cost: cost(), script: [same, same, same] });
    const run = await finished(h, (await h.start(altTask)).runId);
    assert.equal(h.modelCalls, 2);
    assert.equal(run.status, 'limit_reached'); assert.equal(run.stopReason, 'repeat_tool_call');
    assert.equal(run.counters.toolCalls, 1);
    assert.match(run.finalSummary, /^I stopped here to keep this run short\./);
  });
  test('a simple task stops after 4 model calls as Partial (max_steps), with a server note', async (t) => {
    if (skip(t)) return;
    const step = (i) => () => reply([toolUse('read_page_seo', { pageUrl: `https://shop.example/p${i}` })]);
    const h = createHarness({ cost: cost(), script: [0, 1, 2, 3, 4, 5].map(step) });
    const run = await finished(h, (await h.start(altTask)).runId);
    assert.equal(h.modelCalls, 4);
    assert.equal(run.status, 'limit_reached'); assert.equal(run.stopReason, 'max_steps');
    assert.match(run.finalSummary, /No changes were made to your site/);
  });
  test('read_page_seo results are trimmed for an alt task (no FAQ pairs, canonical or meta description)', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' })]),
      () => reply([text('Done.')], 'end_turn'),
    ] });
    await finished(h, (await h.start(altTask)).runId);
    const [res] = lastToolResults(h.requests[1]);
    const body = JSON.parse(res.content);
    assert.equal(body.canonical, undefined); assert.equal(body.metaDescription, undefined); assert.equal(body.faqPairs, undefined);
    assert.ok(Array.isArray(body.notIncluded));
  });
});

describe('cost tracking and the daily budget', () => {
  test('a finished run stores model, task type, tokens and an estimated cost; a cost log line has today\'s total', async (t) => {
    if (skip(t)) return;
    const logs = [];
    const h = createHarness({ cost: cost(), log: (level, event, data) => logs.push({ level, event, data }), script: [
      () => reply([text('Done.')], 'end_turn', { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 }),
    ] });
    const run = await finished(h, (await h.start(altTask)).runId);
    assert.deepEqual({ ...run.counters, _id: undefined }, { _id: undefined, steps: 1, toolCalls: 0, inputTokens: 2000, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 500, suggestions: 0 });
    // Haiku 5.5: input 0.1, output 0.5, cache read 0.01 (0.1x), cache write 0.125 (1.25x) USD per 1M tokens.
    // costEstimate.usd is the $inc'ed sum of the run's llm_calls rows (src/services/ai/llm.js), rounded to 8 decimals per call.
    assert.ok(Math.abs(run.costEstimate.usd - (2000 * 0.1 + 100 * 0.5 + 1000 * 0.01 + 500 * 0.125) / 1e6) < 1e-9);
    const rows = await mongoose.connection.db.collection('llm_calls').find({ runId: run._id }).toArray();
    assert.equal(rows.length, 1);
    assert.deepEqual({ purpose: rows[0].purpose, step: rows[0].step, attempt: rows[0].attempt, model: rows[0].model, cacheTtl: rows[0].cacheTtl },
      { purpose: 'agent:step', step: 1, attempt: 1, model: 'claude-haiku-5-5', cacheTtl: null });
    assert.equal(rows[0].costUsd, run.costEstimate.usd);
    const line = logs.find((l) => l.event === 'agent_run_cost');
    assert.ok(line);
    assert.equal(line.data.model, 'claude-haiku-5-5'); assert.equal(line.data.taskType, 'simple'); assert.equal(line.data.steps, 1);
    assert.ok(line.data.todayUsd >= run.costEstimate.usd);
  });
  test('once today\'s estimated spend reaches DAILY_CLAUDE_BUDGET_USD, new runs are refused with a friendly message and a warning', async (t) => {
    if (skip(t)) return;
    const logs = [];
    const h = createHarness({ cost: cost({ DAILY_CLAUDE_BUDGET_USD: '1' }), log: (level, event, data) => logs.push({ level, event, data }), script: [() => reply([text('Done.')], 'end_turn')] });
    const spent = await AgentRun.create({ projectId: h.projectId, userId: new mongoose.Types.ObjectId(), task: { kind: 'fix_issues' }, status: 'completed', costEstimate: { usd: 1.25, pricingKnown: true } });
    try {
      await assert.rejects(h.start(altTask), (e) => e.code === 'DAILY_BUDGET_REACHED' && e.statusCode === 429 && /today's usage limit/.test(e.message));
      assert.equal(h.modelCalls, 0);
      assert.ok(logs.some((l) => l.level === 'warn' && l.event === 'agent_daily_budget_reached' && l.data.budgetUsd === 1));
      // Yesterday's spend does not count.
      await AgentRun.collection.updateOne({ _id: spent._id }, { $set: { createdAt: new Date(Date.now() - 36 * 60 * 60 * 1000) } });
      const run = await finished(h, (await h.start(altTask)).runId);
      assert.equal(run.status, 'completed');
    } finally {
      await AgentRun.deleteOne({ _id: spent._id });
    }
  });
});

describe('"Fix with AI" (author & schema): server-set pages, read-only tools, kept for follow-ups', () => {
  test('the run stores the pages; only author_fix tools are sent; a follow-up in the chat keeps them', async (t) => {
    if (skip(t)) return;
    const extraTools = createAuthorFixTools({ loadFix: async () => null });
    const h = createHarness({ cost: cost(), extraTools, script: [() => reply([text('Here is the plan for /blog/post.')], 'end_turn'), () => reply([text('Done.')], 'end_turn')] });
    const taskId = new mongoose.Types.ObjectId();
    const { runId } = await h.runner.startRun({
      projectId: h.projectId, userId: h.userId, planId: h.user.subscription.plan,
      task: { kind: 'custom', text: 'Please fix the author photo issue on this page with the Author & Schema fix:\n\n• /blog/post' },
      authorFix: { issueCode: 'author_photo', pages: [{ url: 'https://shop.example/blog/post', taskId: String(taskId) }, { url: 'javascript:alert(1)', taskId: String(taskId) }] },
    });
    const run = await finished(h, runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.authorFix.issueCode, 'author_photo');
    assert.deepEqual(run.authorFix.pages.map((p) => [p.url, String(p.taskId)]), [['https://shop.example/blog/post', String(taskId)]]);
    assert.equal(run.costPlan.focus, 'author_fix'); assert.equal(run.costPlan.writes, false);
    assert.deepEqual(h.requests[0].tools.map((x) => x.name).sort(), ['author_fix_preview', 'author_fix_status']);
    const next = await finished(h, (await h.runner.startRun({ projectId: h.projectId, userId: h.userId, planId: h.user.subscription.plan, task: { kind: 'custom', text: 'I saved the author profile, check again' }, conversationId: String(run.conversationId) })).runId);
    assert.equal(next.authorFix.pages.length, 1); assert.equal(next.costPlan.focus, 'author_fix');
  });
  test('an ordinary chat never gets the author_fix tools', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), extraTools: createAuthorFixTools(), script: [() => reply([text('Done.')], 'end_turn')] });
    await finished(h, (await h.start({ kind: 'fix_issues', maxProposals: 2 })).runId);
    assert.ok(h.requests[0].tools.length > 0);
    assert.ok(h.requests[0].tools.every((x) => !x.name.startsWith('author_fix_')));
  });
});
