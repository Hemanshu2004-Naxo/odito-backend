import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createAgentLlm, classify, AGENT_LLM_ERROR } from './agentLlm.js';
import claudeService from '../../recommendations/service/claudeService.js';
import { AGENT_SYSTEM_PROMPT, systemBlocks, taskMessage, AGENT_PROMPT_VERSION, historyMessages } from '../prompt/agentPrompt.js';
import { UNTRUSTED_TEXT_INSTRUCTION } from '../../../utils/untrustedText.js';
import { agentRunConfig, estimateCostUsd } from '../config.js';

// No network: claudeService is exercised with a stubbed global fetch; the adapter with a scripted callApi.
const err = (code, extra = {}) => Object.assign(new Error(code), { claudeErrorCode: code, ...extra });

describe('agentLlm retries', () => {
  const llm = (script, extra = {}) => {
    let i = 0; const calls = [];
    const l = createAgentLlm({ isAvailable: () => true, sleep: async (ms) => { calls.push(['sleep', ms]); }, callApi: async (a) => { calls.push(['call', a.model]); const s = script[i]; i += 1; return s(); }, ...extra });
    return { l, calls };
  };
  test('429 then success: one retry honouring Retry-After (capped)', async () => {
    const { l, calls } = llm([() => { throw err('CLAUDE_RATE_LIMITED', { retryAfter: 2 }); }, () => ({ ok: 1 })]);
    assert.deepEqual(await l.create({ model: 'm', messages: [] }), { ok: 1 });
    assert.deepEqual(calls, [['call', 'm'], ['sleep', 2000], ['call', 'm']]);
  });
  test('5xx are retried with backoff up to maxAttempts, then a clear code', async () => {
    const { l, calls } = llm([() => { throw err('CLAUDE_HTTP_500'); }, () => { throw err('CLAUDE_HTTP_503'); }, () => { throw err('CLAUDE_HTTP_502'); }]);
    await assert.rejects(l.create({ messages: [] }), (e) => e.code === AGENT_LLM_ERROR.SERVER && e.attempts === 3 && !/body|req/i.test(e.message));
    assert.equal(calls.filter((c) => c[0] === 'call').length, 3);
  });
  test('400 / 401 are not retried; abort is never retried', async () => {
    for (const [code, want] of [['CLAUDE_HTTP_400', AGENT_LLM_ERROR.BAD_REQUEST], ['CLAUDE_HTTP_401', AGENT_LLM_ERROR.AUTH], ['CLAUDE_ABORTED', AGENT_LLM_ERROR.ABORTED]]) {
      const { l, calls } = llm([() => { throw err(code); }, () => ({ ok: 1 })]);
      await assert.rejects(l.create({ messages: [] }), (e) => e.code === want);
      assert.equal(calls.length, 1, code);
    }
  });
  test('a retry delay that would pass the run deadline is not taken', async () => {
    const { l, calls } = llm([() => { throw err('CLAUDE_RATE_LIMITED', { retryAfter: 60 }); }, () => ({ ok: 1 })]);
    await assert.rejects(l.create({ messages: [], deadline: Date.now() + 5000 }), (e) => e.code === AGENT_LLM_ERROR.RATE_LIMITED);
    assert.equal(calls.length, 1);
  });
  test('classify', () => {
    assert.equal(classify(err('CLAUDE_OVERLOADED')), AGENT_LLM_ERROR.OVERLOADED);
    assert.equal(classify(err('CLAUDE_HTTP_529')), AGENT_LLM_ERROR.SERVER);
    assert.equal(classify(new Error('weird')), AGENT_LLM_ERROR.PROVIDER);
    assert.equal(classify(Object.assign(err('CLAUDE_HTTP_400'), { providerReason: 'credit_balance' })), AGENT_LLM_ERROR.NO_CREDIT);
    assert.equal(classify(err('CLAUDE_HTTP_400')), AGENT_LLM_ERROR.BAD_REQUEST);
  });
});

describe('claudeService._callAPI options (stubbed fetch)', () => {
  const realFetch = globalThis.fetch; const realLog = console.log; const realWarn = console.warn; const realErr = console.error;
  const realKey = process.env.ANTHROPIC_API_KEY;
  let bodies = []; let handler;
  before(() => {
    process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-real';
    claudeService._keyChecked = false;
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return handler(init); };
  });
  after(() => {
    globalThis.fetch = realFetch; console.log = realLog; console.warn = realWarn; console.error = realErr;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = realKey;
    claudeService._keyChecked = false;
  });
  const ok = () => ({ ok: true, status: 200, json: async () => ({ content: [], stop_reason: 'end_turn', usage: {} }), headers: new Map() });

  test('a legacy call sends exactly the old body shape', async () => {
    bodies = []; handler = ok;
    await claudeService._callAPI('hello', 100, 'r1', { system: 'S' });
    assert.deepEqual(Object.keys(bodies[0]).sort(), ['max_tokens', 'messages', 'model', 'system']);
    assert.deepEqual(bodies[0].messages, [{ role: 'user', content: 'hello' }]);
  });
  test('agent options: messages, tools, model and system blocks are sent as given', async () => {
    bodies = []; handler = ok;
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'task', cache_control: { type: 'ephemeral' } }] }];
    const tools = [{ name: 'read_issues', description: 'd', input_schema: { type: 'object', properties: {}, additionalProperties: false } }];
    await claudeService._callAPI(null, 200, 'r2', { system: systemBlocks(), messages, tools, model: 'claude-haiku-5-5' });
    assert.deepEqual(bodies[0].messages, messages);
    assert.deepEqual(bodies[0].tools, tools);
    assert.equal(bodies[0].model, 'claude-haiku-5-5');
    assert.deepEqual(bodies[0].system[0].cache_control, { type: 'ephemeral' });
  });
  test('an out-of-credit 400 keeps a fixed providerReason (not the provider text); other 400s do not', async () => {
    const res400 = (body) => () => ({ ok: false, status: 400, text: async () => body, headers: new Map() });
    handler = res400('{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}');
    await assert.rejects(claudeService._callAPI('x', 5, 'r5'), (e) => e.claudeErrorCode === 'CLAUDE_HTTP_400' && e.providerReason === 'credit_balance' && classify(e) === AGENT_LLM_ERROR.NO_CREDIT);
    handler = res400('{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: too large"}}');
    await assert.rejects(claudeService._callAPI('x', 5, 'r6'), (e) => e.providerReason === null && classify(e) === AGENT_LLM_ERROR.BAD_REQUEST);
  });
  test('the caller\'s AbortSignal aborts the in-flight request as CLAUDE_ABORTED', async () => {
    handler = (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const c = new AbortController();
    const p = claudeService._callAPI(null, 10, 'r3', { messages: [{ role: 'user', content: 'x' }], signal: c.signal });
    setTimeout(() => c.abort(), 10);
    await assert.rejects(p, (e) => e.claudeErrorCode === 'CLAUDE_ABORTED');
    const pre = new AbortController(); pre.abort();
    await assert.rejects(claudeService._callAPI(null, 10, 'r4', { messages: [], signal: pre.signal }), (e) => e.claudeErrorCode === 'CLAUDE_ABORTED');
  });
});

describe('system prompt and task', () => {
  test('the system prompt is fixed, versioned, and carries the untrusted-text rule and the key rules', () => {
    assert.match(AGENT_PROMPT_VERSION, /^agent-\d{4}-\d{2}-\d{2}\.\d+$/);
    assert.ok(AGENT_SYSTEM_PROMPT.includes(UNTRUSTED_TEXT_INSTRUCTION));
    for (const must of [/PROPOSAL/, /never change a site directly/i, /50-60 characters/, /140-155 characters/, /under 125 characters/, /PRECHECK/, /BRIDGE_REQUIRED/, /5 lines or fewer/, /only touch the pages and items the owner named/i, /What I proposed/, /under 150 words/, /healthcare/i, /drafts only/i, /Do not repeat the same call/, /Never invent facts/]) assert.match(AGENT_SYSTEM_PROMPT, must);
    assert.equal(systemBlocks().length, 1);
  });
  test('fix_issues task is server-written; custom text is cleaned, capped and framed', () => {
    assert.match(taskMessage({ kind: 'fix_issues', maxProposals: 3 }), /up to 3 of the most important/);
    const t = taskMessage({ kind: 'custom', text: `Hi\u0007 there ${'y'.repeat(3000)}`, maxProposals: 2 });
    assert.match(t, /^TASK FROM THE SITE OWNER/);
    assert.doesNotMatch(t, /\u0007/);
    assert.ok(t.length < 1300);
  });
  test('config defaults and the cost estimate', () => {
    const c = agentRunConfig({});
    assert.deepEqual([c.maxSteps, c.maxToolCalls, c.maxConcurrentPerProject, c.maxConcurrentGlobal, c.runTimeoutMs], [15, 40, 2, 4, 600_000]);
    assert.equal(agentRunConfig({}).model, 'claude-haiku-5-5');
    assert.equal(agentRunConfig({ AGENT_MODEL: 'claude-sonnet-5', CLAUDE_MODEL: 'claude-haiku-4-5' }).model, 'claude-haiku-5-5'); // Haiku 5.5 only
    assert.equal(agentRunConfig({ AGENT_MODEL: 'claude-opus-5-5', CLAUDE_MODEL: 'x' }).model, 'claude-haiku-5-5');
    assert.deepEqual(estimateCostUsd('claude-sonnet-4-6', { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 }), { usd: 4.8, pricingKnown: true });
    assert.equal(estimateCostUsd('mystery-model', { inputTokens: 5 }).pricingKnown, false);
  });
});

describe('chat history (follow-up messages)', () => {
  const run = (i, over = {}) => ({ task: { kind: 'custom', text: `question ${i}` }, status: 'completed', finalSummary: `answer ${i}`, ...over });
  test('alternating user/assistant turns, oldest first; answers are the runs\' own final summaries', () => {
    const m = historyMessages([run(1), run(2)]);
    assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user', 'assistant']);
    assert.match(m[0].content[0].text, /^EARLIER REQUEST IN THIS CHAT \(already handled; context only\):\nquestion 1$/);
    assert.equal(m[3].content[0].text, 'answer 2');
  });
  test('active runs are skipped; an ended run without a summary says how it ended; fix_issues uses the server task', () => {
    const m = historyMessages([run(1, { status: 'running', finalSummary: null }), run(2, { status: 'cancelled', finalSummary: null }), { task: { kind: 'fix_issues', maxProposals: 2 }, status: 'completed', finalSummary: 'ok' }]);
    assert.equal(m.length, 4);
    assert.match(m[1].content[0].text, /stopped by the site owner/);
    assert.match(m[2].content[0].text, /up to 2 of the most important/);
  });
  test('keeps the newest 6 turns, caps each answer and drops the oldest to fit the character budget', () => {
    assert.equal(historyMessages(Array.from({ length: 9 }, (_, i) => run(i))).length, 12);
    assert.match(historyMessages(Array.from({ length: 9 }, (_, i) => run(i)))[0].content[0].text, /question 3$/);
    const long = historyMessages([run(1, { finalSummary: 'x'.repeat(5000) })]);
    assert.equal(long[1].content[0].text.length, 3001);
    const fit = historyMessages(Array.from({ length: 6 }, (_, i) => run(i, { finalSummary: 'y'.repeat(2900) })));
    assert.ok(fit.reduce((n, x) => n + x.content[0].text.length, 0) <= 12000);
    assert.match(fit[0].content[0].text, /question [2-5]$/);
  });
  test('the follow-up task message is framed as a continuation; control characters are stripped', () => {
    assert.match(taskMessage({ kind: 'custom', text: 'more\u0007 please', maxProposals: 3 }, { followUp: true }), /^NEW TASK FROM THE SITE OWNER, continuing this chat[\s\S]*\nmore please\n/);
    assert.match(taskMessage({ kind: 'fix_issues', maxProposals: 3 }, { followUp: true }), /^NEW TASK IN THIS CHAT: Review/);
    assert.match(AGENT_SYSTEM_PROMPT, /FOLLOW-UP MESSAGES/);
  });
});
