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
import { BATCH_HINT } from './agentRunner.js';

// Cost-control follow-ups: run counting, per-site budget, a 2-image alt run inside the step cap, alt-text vision.
// Scripted fake Anthropic client and a throwaway local MongoDB (random name, dropped at the end). No network.
dotenv.config();
const DB_NAME = `odito_agentcost2_test_${crypto.randomBytes(4).toString('hex')}`;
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

const cost = (env = {}) => Object.freeze({ ...costControlsConfig({ DAILY_CLAUDE_BUDGET_USD: '0', DAILY_CLAUDE_BUDGET_PER_SITE_USD: '0', ...env }), env });
const ALT = 'Please help me add alt text to this image:\n• hero.webp (on /about)\n\nLook at each page and write a short, plain description of what each image shows, then propose it so I can approve it before anything changes. Only change this one.';
const altTask = { kind: 'custom', text: ALT };
const finished = async (h, runId) => { await h.runner.waitFor(runId); return AgentRun.findById(runId).lean(); };
const lastToolResults = (req) => (req.messages.at(-1)?.content || []).filter((b) => b.type === 'tool_result');
const monthRuns = async (h) => (await h.counters.get('user_month', h.userId, new Date()))?.runs || 0;

// Two images on two pages, as the Weekly Tasks handoff writes it.
const TWO = 'Please help me add alt text to these 2 images:\n• hero.webp (on /about)\n• team.jpg (on /contact-us)\n\nLook at each page and write a short, plain description of what each image shows, then propose it so I can approve it before anything changes. Only change these.';
const IMAGES = {
  about: { src: 'https://shop.example/u/hero.webp', alt: '', wp_attachment_id: 101 },
  'contact-us': { src: 'https://shop.example/u/team.jpg', alt: '', wp_attachment_id: 102 },
};
const crawled = async ({ pageUrls }) => {
  const key = Object.keys(IMAGES).find((k) => pageUrls.some((u) => u.includes(`/${k}`)));
  return key ? { images: [IMAGES[key]], scraped_at: '2026-11-30T00:00:00Z' } : null;
};
const resolved = async (c, snap) => ({ status: 'resolved', attachmentId: snap.wpAttachmentId });
const REASON = 'The image has no alt text, so screen readers skip it.';

describe('run counting', () => {
  test('a Blocked run is not counted toward the monthly run allowance; a run that reaches Claude is counted once', async (t) => {
    if (skip(t)) return;
    const h = createHarness({
      cost: cost(),
      connections: { wordpress: { connected: true, bridgeInstalled: false }, searchConsole: { connected: false }, businessProfile: { connected: false } },
      script: [
        () => reply([toolUse('read_issues', { limit: 5 })]),
        () => reply([text('Your open issues are listed above.')], 'end_turn'),
      ],
    });
    const blocked = await finished(h, (await h.start(altTask)).runId);
    assert.equal(blocked.status, 'blocked');
    assert.equal(await monthRuns(h), 0);
    const asked = await finished(h, (await h.start({ kind: 'custom', text: 'Which pages have the most issues? Just tell me.' })).runId);
    assert.equal(asked.status, 'completed'); assert.equal(asked.counters.steps, 2);
    assert.equal(await monthRuns(h), 1);
  });
  test('without cost controls the run is still counted at start (unchanged)', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ script: [() => { throw Object.assign(new Error('x'), { claudeErrorCode: 'CLAUDE_HTTP_400' }); }] });
    await finished(h, (await h.start(altTask)).runId);
    assert.equal(await monthRuns(h), 1);
  });
});

describe('per-site budget', () => {
  test('a site over DAILY_CLAUDE_BUDGET_PER_SITE_USD is refused; another site keeps running', async (t) => {
    if (skip(t)) return;
    const logs = [];
    const env = { DAILY_CLAUDE_BUDGET_PER_SITE_USD: '0.5', DAILY_CLAUDE_BUDGET_USD: '100' };
    const a = createHarness({ cost: cost(env), log: (level, event, data) => logs.push({ level, event, data }), script: [() => reply([text('Done.')], 'end_turn')] });
    const b = createHarness({ cost: cost(env), script: [() => reply([text('Done.')], 'end_turn')] });
    const spent = await AgentRun.create({ projectId: a.projectId, userId: a.userId, task: { kind: 'fix_issues' }, status: 'completed', costEstimate: { usd: 0.55, pricingKnown: true } });
    try {
      await assert.rejects(a.start(altTask), (e) => e.code === 'SITE_DAILY_BUDGET_REACHED' && e.statusCode === 429 && /for this website/.test(e.message));
      assert.equal(a.modelCalls, 0);
      assert.ok(logs.some((l) => l.level === 'warn' && l.event === 'agent_site_daily_budget_reached' && l.data.projectId === a.projectId));
      const other = await finished(b, (await b.start(altTask)).runId);
      assert.equal(other.status, 'completed');
    } finally { await AgentRun.deleteOne({ _id: spent._id }); }
  });
  test('the per-site default is 0.50 USD', () => {
    assert.equal(costControlsConfig({}).dailyBudgetPerSiteUsd, 0.5);
  });
});

describe('2-image alt-text run and the 4-step cap', () => {
  test('reads batched in one step and proposals in one step: done in 3 steps with 2 proposals', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), findCrawledPage: crawled, resolveAttachment: resolved, script: [
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' }), toolUse('read_page_seo', { pageUrl: 'https://shop.example/contact-us' })]),
      () => reply([
        toolUse('propose_image_alt', { pageUrl: 'https://shop.example/about', imageUrl: 'https://shop.example/u/hero.webp', value: 'Team meeting around a laptop in a bright office', reason: REASON }),
        toolUse('propose_image_alt', { pageUrl: 'https://shop.example/contact-us', imageUrl: 'https://shop.example/u/team.jpg', value: 'Five people from the team smiling outside the office', reason: REASON }),
      ]),
      () => reply([text('What I proposed: alt text for 2 images. What you need to do: approve them.')], 'end_turn'),
    ] });
    const run = await finished(h, (await h.start({ kind: 'custom', text: TWO })).runId);
    assert.equal(run.status, 'completed', JSON.stringify(run.error));
    assert.equal(run.counters.steps, 3);
    assert.equal(run.counters.toolCalls, 4);
    assert.equal(run.proposalIds.length, 2);
    assert.equal(h.writes().length, 0);
  });
  test('even one page per step still fits: read, read, propose both, summary = 4 steps', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), findCrawledPage: crawled, resolveAttachment: resolved, script: [
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' })]),
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/contact-us' })]),
      () => reply([
        toolUse('propose_image_alt', { pageUrl: 'https://shop.example/about', imageUrl: 'https://shop.example/u/hero.webp', value: 'Team meeting around a laptop in a bright office', reason: REASON }),
        toolUse('propose_image_alt', { pageUrl: 'https://shop.example/contact-us', imageUrl: 'https://shop.example/u/team.jpg', value: 'Five people from the team smiling outside the office', reason: REASON }),
      ]),
      () => reply([text('Proposed 2 alt texts.')], 'end_turn'),
    ] });
    const run = await finished(h, (await h.start({ kind: 'custom', text: TWO })).runId);
    assert.equal(run.status, 'completed'); assert.equal(run.counters.steps, 4); assert.equal(run.proposalIds.length, 2);
  });
  test('simple tasks carry the batching line (cache breakpoint stays on the newest block); standard tasks do not', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [() => reply([text('Done.')], 'end_turn'), () => reply([text('Done.')], 'end_turn')] });
    await finished(h, (await h.start({ kind: 'custom', text: TWO })).runId);
    const first = h.requests[0].messages.at(-1).content;
    assert.equal(first.at(-1).text, BATCH_HINT);
    assert.equal(first.at(-1).cache_control?.type, 'ephemeral');
    await finished(h, (await h.start({ kind: 'fix_issues', maxProposals: 2 })).runId);
    assert.equal(h.requests[1].messages.at(-1).content.some((b) => b.text === BATCH_HINT), false);
  });
});

describe('site address', () => {
  test('the first request tells the agent the project\'s website, so page paths can become full URLs', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ cost: cost(), script: [() => reply([text('Done.')], 'end_turn')] });
    await finished(h, (await h.start({ kind: 'custom', text: 'Please help me fix the page titles of these 8 pages:\n• /a\n• /b\n• /c\n• /d\n• /e\n• /f\n• /g\n• /h\n\nRead each page and suggest a clear title, then propose it so I can approve it before anything changes. Only change these.', maxProposals: 8 })).runId);
    const blocks = h.requests[0].messages.at(-1).content.map((b) => b.text);
    assert.ok(blocks.includes('This website is https://shop.example. A page named by its path (like /about) is on this website: use https://shop.example/about as its full URL.'));
    assert.match(blocks[0], /at most 8 proposals/);
  });
});

describe('alt-text vision', () => {
  test('on: read_page_seo results of an alt task carry the images; extra tokens are logged and stored', async (t) => {
    if (skip(t)) return;
    const logs = [];
    const calls = [];
    const vision = { async imageBlocks(ctx, textResult) { calls.push(JSON.parse(textResult).images.length); return { blocks: [{ type: 'text', text: 'Image https://shop.example/u/hero.webp:' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }], images: 1, estTokens: 350, skipped: [] }; } };
    const h = createHarness({ cost: cost(), vision, findCrawledPage: crawled, log: (level, event, data) => logs.push({ level, event, data }), script: [
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' })]),
      () => reply([text('Done.')], 'end_turn'),
    ] });
    const run = await finished(h, (await h.start(altTask)).runId);
    const [res] = lastToolResults(h.requests[1]);
    assert.ok(Array.isArray(res.content));
    assert.equal(res.content[0].type, 'text'); JSON.parse(res.content[0].text);
    assert.equal(res.content.at(-1).type, 'image');
    assert.deepEqual(calls, [1]);
    assert.ok(logs.some((l) => l.event === 'agent_alt_vision' && l.data.images === 1 && l.data.estImageTokens === 350));
    assert.equal(logs.find((l) => l.event === 'agent_run_cost').data.visionEstImageTokens, 350);
    assert.deepEqual(run.costPlan.vision, { images: 1, estTokens: 350 });
  });
  test('never used for non-alt tasks', async (t) => {
    if (skip(t)) return;
    let used = 0;
    const vision = { async imageBlocks() { used += 1; return { blocks: [], images: 0, estTokens: 0, skipped: [] }; } };
    const h = createHarness({ cost: cost(), vision, script: [
      () => reply([toolUse('read_page_seo', { pageUrl: 'https://shop.example/about' })]),
      () => reply([text('Done.')], 'end_turn'),
    ] });
    await finished(h, (await h.start({ kind: 'custom', text: 'Fix the page title of /about please.' })).runId);
    assert.equal(used, 0);
    assert.equal(typeof lastToolResults(h.requests[1])[0].content, 'string');
  });
});
