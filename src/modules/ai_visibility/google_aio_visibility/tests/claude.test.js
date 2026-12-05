import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { getClaudeConfig, CLAUDE_ENDPOINT, CLAUDE_ENDPOINT_PATH } from '../claude/claudeConfig.js';
import { buildClaudeRequest, claudeRequestMetadata } from '../claude/claudeRequestBuilder.js';
import { parseClaudeResponse } from '../claude/claudeResponseParser.js';
import { fetchClaudeResponse } from '../claude/claudeProvider.js';
import { CLAUDE_ERROR, toClaudeError } from '../claude/claudeErrors.js';
import { analyzeClaudeResponse, CLAUDE_ANALYSIS_VERSION } from '../claude/claudeAnalysis.js';
import { computeClaudeMetrics } from '../claude/claudeMetrics.js';
import { buildClaudeSuccessPatch, buildClaudeFailurePatch } from '../claude/claudeStep.js';
import { RequestConfigError } from '../provider/requestBuilder.js';
import { GOOGLE_AIO_ERROR } from '../provider/providerErrors.js';

/**
 * Claude add-on, pure parts: request, response parsing, error classification, provider retries, analysis and metrics. Synthetic
 * responses in the documented DataForSEO LLM Responses shape (the same shape the manual Postman check returned). No paid request is made.
 */

const SECTIONS = [
  { type: 'text', text: 'Based on my search, here are the top eye hospitals in Parel:\n\n1. **ASG Eye Hospital**\n   - ', annotations: null },
  { type: 'text', text: 'Located at 2-A, Trust House, Parel (E).', annotations: [{ title: 'ASG Eye Hospital Parel', url: 'https://www.asgeye.example/parel?utm_source=x#top' }, { title: 'Practo', url: 'https://www.practo.example/mumbai/eye' }] },
  { type: 'text', text: '\n2. Sankara Eye Care is another option.', annotations: [{ title: 'bad', url: 'javascript:alert(1)' }, { title: 'duplicate', url: 'https://www.practo.example/mumbai/eye' }] },
];
const claudeResponse = (sections = SECTIONS, task = {}, result = {}) => ({
  status_code: 20000, status_message: 'Ok.', cost: 0.0124,
  tasks: [{
    id: '11201234-1234-0000-0000-abcdef012345', status_code: 20000, cost: 0.0124,
    result: [{ model_name: 'claude-sonnet-4-5', input_tokens: 1200, output_tokens: 480, web_search_calls: 2, money_spent: 0.0124, datetime: '2026-11-21 06:30:00 +00:00', fan_out_queries: ['best eye hospital parel', 'parel eye hospital lasik'], items: [{ type: 'message', sections }], ...result }],
    ...task,
  }],
});
const TARGET = { brandNames: ['ASG Eye Hospital'], brandMatchReliable: true, competitors: ['Sankara Eye Care', 'Vasan Eye Care'], targetHost: 'asgeye.example', ownedHosts: ['asgeye.example'] };
const taskError = (code, message) => Object.assign(new Error(`DataForSEO task error: ${message} (code ${code})`), { isApiError: true, isTaskError: true, taskStatusCode: code, taskStatusMessage: message, taskId: '11201234-0000' });
const cfg = (env = {}) => getClaudeConfig({ GOOGLE_AIO_VISIBILITY_MAX_RETRIES: '1', ...env });

describe('claude config', () => {
  test('defaults: claude-haiku-5-5, 1500 tokens, no temperature (Haiku 5.5 rejects a non-default one), web search on, on by default', () => {
    const c = getClaudeConfig({});
    assert.deepEqual([c.allowed, c.modelName, c.maxOutputTokens, c.temperature, c.webSearch], [true, 'claude-haiku-5-5', 1500, null, true]);
    assert.equal(CLAUDE_ENDPOINT, 'https://api.dataforseo.com/v3/ai_optimization/claude/llm_responses/live');
    assert.equal(CLAUDE_ENDPOINT_PATH, 'ai_optimization/claude/llm_responses/live');
  });
  test('the operator can switch it off, change the model and tune within safe bounds', () => {
    const c = getClaudeConfig({ GOOGLE_AIO_CLAUDE_ENABLED: 'false', GOOGLE_AIO_CLAUDE_MODEL: 'claude-haiku-5-5', GOOGLE_AIO_CLAUDE_MAX_OUTPUT_TOKENS: '999999', GOOGLE_AIO_CLAUDE_TEMPERATURE: '7', GOOGLE_AIO_CLAUDE_WEB_SEARCH: 'no' });
    assert.deepEqual([c.allowed, c.modelName, c.webSearch], [false, 'claude-haiku-5-5', false]);
    assert.equal(c.maxOutputTokens, 1500, 'an out-of-range value falls back to the default');
    assert.equal(c.temperature, null, 'an out-of-range temperature is not sent');
    assert.equal(getClaudeConfig({ GOOGLE_AIO_CLAUDE_TEMPERATURE: '0.5' }).temperature, 0.5);
    assert.equal(getClaudeConfig({ GOOGLE_AIO_CLAUDE_MODEL: 'claude-sonnet-4-5' }).modelName, 'claude-haiku-5-5', 'only Haiku 5.5 is allowed');
  });
});

describe('claude request', () => {
  test('is exactly the manual check body plus the market country, and carries nothing else', () => {
    const body = buildClaudeRequest({ question: '  Which Eye hospitals should I consider in parel?  ', countryIso: 'in', config: cfg() });
    assert.deepEqual(body, { user_prompt: 'Which Eye hospitals should I consider in parel?', model_name: 'claude-haiku-5-5', max_output_tokens: 1500, web_search: true, web_search_country_iso_code: 'IN' });
    assert.equal(buildClaudeRequest({ question: 'q?', config: cfg({ GOOGLE_AIO_CLAUDE_TEMPERATURE: '0.5' }) }).temperature, 0.5, 'sent only when the operator sets one');
    assert.ok(!('tag' in body) && !('system_message' in body), 'no extra fields the endpoint may reject');
  });
  test('the country is left out when web search is off or the code is not two letters', () => {
    assert.ok(!('web_search_country_iso_code' in buildClaudeRequest({ question: 'q?', countryIso: 'IN', config: cfg({ GOOGLE_AIO_CLAUDE_WEB_SEARCH: 'false' }) })));
    assert.ok(!('web_search_country_iso_code' in buildClaudeRequest({ question: 'q?', countryIso: 'IND', config: cfg() })));
    assert.ok(!('web_search_country_iso_code' in buildClaudeRequest({ question: 'q?', config: cfg() })));
  });
  test('an empty or over-long question is refused before any request', () => {
    assert.throws(() => buildClaudeRequest({ question: '   ', config: cfg() }), (e) => e instanceof RequestConfigError && e.code === 'EMPTY_QUESTION');
    assert.throws(() => buildClaudeRequest({ question: 'x'.repeat(701), config: cfg() }), (e) => e.code === 'QUESTION_TOO_LONG');
  });
  test('the stored request metadata never holds the prompt', () => {
    const meta = claudeRequestMetadata(buildClaudeRequest({ question: 'secret question?', countryIso: 'IN', config: cfg() }));
    assert.ok(!JSON.stringify(meta).includes('secret question'));
    assert.deepEqual([meta.method, meta.endpoint, meta.model_name, meta.web_search], ['POST', CLAUDE_ENDPOINT_PATH, 'claude-haiku-5-5', true]);
  });
});

describe('claude response parsing', () => {
  test('joins the text sections in order, collects the annotation sources once and reports usage and cost', () => {
    const p = parseClaudeResponse(claudeResponse());
    assert.equal(p.text, 'Based on my search, here are the top eye hospitals in Parel:\n\n1. **ASG Eye Hospital**\n   - Located at 2-A, Trust House, Parel (E).\n2. Sankara Eye Care is another option.');
    assert.equal(p.markdown, p.text);
    assert.deepEqual(p.references.map((r) => r.host), ['asgeye.example', 'practo.example'], 'the same page cited twice is kept once');
    assert.equal(p.references[0].normalizedUrl, 'https://asgeye.example/parel');
    assert.equal(p.rejectedReferences, 1, 'a javascript: URL is rejected, not stored');
    assert.deepEqual([p.cost, p.modelName, p.requestId], [0.0124, 'claude-sonnet-4-5', '11201234-1234-0000-0000-abcdef012345']);
    assert.deepEqual(p.usage, { inputTokens: 1200, outputTokens: 480, webSearchCalls: 2 });
    assert.deepEqual(p.fanOutQueries, ['best eye hospital parel', 'parel eye hospital lasik']);
    assert.ok(p.datetime instanceof Date);
  });
  test('an answer with no annotations is valid (no sources to inspect), and a missing cost stays null', () => {
    const p = parseClaudeResponse(claudeResponse([{ type: 'text', text: 'Some answer.', annotations: null }], { cost: undefined }, { money_spent: undefined }));
    assert.equal(p.references.length, 0);
    assert.equal(p.cost, null);
  });
  test('falls back to the result money_spent when the task has no cost', () => {
    assert.equal(parseClaudeResponse(claudeResponse(SECTIONS, { cost: undefined })).cost, 0.0124);
  });
  test('a response with no task, no result, a non-list items or no answer text is malformed', () => {
    for (const bad of [{}, { tasks: [] }, { tasks: [{ result: null }] }, claudeResponse(SECTIONS, {}, { items: 'x' }), claudeResponse([]), claudeResponse([{ type: 'text', text: '   ' }]), claudeResponse([{ type: 'image', text: 'x' }])]) {
      assert.throws(() => parseClaudeResponse(bad), (e) => e.code === GOOGLE_AIO_ERROR.MALFORMED_RESPONSE);
    }
  });
});

describe('claude errors', () => {
  test('keep the Google classification but are named CLAUDE_*', () => {
    const e = toClaudeError(taskError(40101, 'Internal SE server error.'));
    assert.equal(e.code, CLAUDE_ERROR.SEARCH_ENGINE_ERROR);
    assert.equal(e.code, 'CLAUDE_SEARCH_ENGINE_ERROR');
    assert.deepEqual([e.retryable, e.fatal, e.providerCode], [true, false, 40101]);
    const auth = toClaudeError(taskError(40100, 'You are not authorized'));
    assert.deepEqual([auth.code, auth.retryable, auth.fatal], ['CLAUDE_AUTH_FAILED', false, true]);
  });
});

describe('claude provider', () => {
  const fast = { sleep: async () => {}, random: () => 0 };
  test('one question = one request, parsed, with an attempt log', async () => {
    let sent = 0;
    const r = await fetchClaudeResponse({ question: 'Which eye hospitals?', countryIso: 'IN' }, { config: cfg(), ...fast, send: async (body, o) => { sent += 1; assert.equal(body.user_prompt, 'Which eye hospitals?'); assert.equal(o.timeoutMs, 120_000); return claudeResponse(); } });
    assert.equal(sent, 1);
    assert.deepEqual([r.attempts, r.attemptLog.length, r.attemptLog[0].outcome], [1, 1, 'ok']);
    assert.equal(r.request.model_name, 'claude-haiku-5-5');
  });
  test('a transient search-engine error is retried once, then succeeds', async () => {
    let n = 0;
    const r = await fetchClaudeResponse({ question: 'q?' }, { config: cfg(), ...fast, send: async () => { n += 1; if (n === 1) throw taskError(40101, 'Internal SE server error.'); return claudeResponse(); } });
    assert.equal(n, 2);
    assert.deepEqual([r.attempts, r.attemptLog.map((a) => a.outcome)], [2, ['CLAUDE_SEARCH_ENGINE_ERROR', 'ok']]);
  });
  test('a persistent transient error is thrown after the bounded retries with its diagnostics', async () => {
    let n = 0;
    await assert.rejects(
      () => fetchClaudeResponse({ question: 'q?' }, { config: cfg(), ...fast, send: async () => { n += 1; throw taskError(40101, 'Internal SE server error.'); } }),
      (e) => e.code === 'CLAUDE_SEARCH_ENGINE_ERROR' && e.attempts === 2 && e.retryable === true && e.attemptLog.length === 2 && e.providerCode === 40101 && e.taskIdReturned === true,
    );
    assert.equal(n, 2);
  });
  test('an account error is fatal and is never retried (every request is billed)', async () => {
    let n = 0;
    await assert.rejects(() => fetchClaudeResponse({ question: 'q?' }, { config: cfg(), ...fast, send: async () => { n += 1; throw taskError(40200, 'Payment required'); } }), (e) => e.code === 'CLAUDE_INSUFFICIENT_CREDITS' && e.fatal === true && e.attempts === 1);
    assert.equal(n, 1);
  });
  test('a malformed response is a failed question, not retried', async () => {
    let n = 0;
    await assert.rejects(() => fetchClaudeResponse({ question: 'q?' }, { config: cfg(), ...fast, send: async () => { n += 1; return { tasks: [{ result: [{ items: [] }] }] }; } }), (e) => e.code === 'CLAUDE_MALFORMED_RESPONSE' && e.retryable === false);
    assert.equal(n, 1);
  });
  test('a timeout and a network error are transient', async () => {
    for (const err of [Object.assign(new Error('timeout of 120000ms exceeded'), { code: 'ECONNABORTED', isAxiosError: true }), Object.assign(new Error('reset'), { code: 'ECONNRESET', isAxiosError: true })]) {
      let n = 0;
      await assert.rejects(() => fetchClaudeResponse({ question: 'q?' }, { config: cfg(), ...fast, send: async () => { n += 1; throw err; } }), (e) => e.retryable === true && e.code.startsWith('CLAUDE_'));
      assert.equal(n, 2);
    }
  });
});

describe('claude analysis', () => {
  const answer = parseClaudeResponse(claudeResponse());
  test('uses the same mention and citation definitions as Google', () => {
    const a = analyzeClaudeResponse(answer, TARGET);
    assert.equal(a.analysisVersion, CLAUDE_ANALYSIS_VERSION);
    assert.equal(a.mention.mentioned, true);
    assert.equal(a.ownedCited, true);
    assert.deepEqual(a.ownedPages, ['https://asgeye.example/parel']);
    assert.equal(a.ownedCitationCount, 1);
    assert.deepEqual(a.competitors.map((c) => [c.name, c.mentioned]), [['Sankara Eye Care', true], ['Vasan Eye Care', false]]);
  });
  test('a business that is not named and not linked is neither mentioned nor cited', () => {
    const a = analyzeClaudeResponse(parseClaudeResponse(claudeResponse([{ type: 'text', text: 'Try Practo for options.', annotations: [{ title: 'Practo', url: 'https://www.practo.example/x' }] }])), TARGET);
    assert.deepEqual([a.mention.mentioned, a.ownedCited, a.ownedPages], [false, false, []]);
  });
  test('no source links means the citation cannot be judged (null), not "not cited"', () => {
    const a = analyzeClaudeResponse(parseClaudeResponse(claudeResponse([{ type: 'text', text: 'ASG Eye Hospital is good.', annotations: null }])), TARGET);
    assert.deepEqual([a.mention.mentioned, a.referencesStatus, a.ownedCited], [true, 'unavailable', null]);
  });
});

describe('claude persisted patches', () => {
  const now = new Date('2026-11-21T07:00:00Z');
  test('a success patch stores the answer, sources, usage, analysis and cost, and never the prompt', () => {
    const result = { ...parseClaudeResponse(claudeResponse()), request: buildClaudeRequest({ question: 'secret?', countryIso: 'IN', config: cfg() }), attempts: 2, attemptLog: [{ attempt: 1, outcome: 'CLAUDE_SEARCH_ENGINE_ERROR' }, { attempt: 2, outcome: 'ok' }], durationMs: 9000 };
    const p = buildClaudeSuccessPatch({ result, target: TARGET, config: cfg(), now });
    assert.deepEqual([p.status, p.attempts, p.modelName, p.costStatus, p.cost, p.costUnit, p.analysisStatus, p.analysisVersion], ['succeeded', 2, 'claude-sonnet-4-5', 'reported', 0.0124, 'USD', 'analysed', CLAUDE_ANALYSIS_VERSION]);
    assert.equal(p.references.length, 2);
    assert.equal(p.references[0].isOwned, true);
    assert.ok(!JSON.stringify(p.request).includes('secret?'));
    assert.deepEqual(p.diagnostics.attemptLog.map((a) => a.attempt), [1, 2]);
  });
  test('an answer whose analysis throws is still kept, marked failed', () => {
    const result = { ...parseClaudeResponse(claudeResponse()), request: buildClaudeRequest({ question: 'q?', config: cfg() }) };
    const p = buildClaudeSuccessPatch({ result, target: null, config: cfg(), now });
    assert.deepEqual([p.status, p.analysisStatus, p.analysis, typeof p.text], ['succeeded', 'failed', null, 'string']);
  });
  test('a failure patch records the provider diagnostics and an unknown (never zero) cost', () => {
    const error = toClaudeError(taskError(40101, 'Internal SE server error.'));
    error.attempts = 2; error.attemptLog = [{ attempt: 1 }, { attempt: 2 }]; error.durationMs = 33_000;
    const p = buildClaudeFailurePatch({ error, startedAt: new Date(now.getTime() - 34_000), now });
    assert.deepEqual([p.status, p.errorCode, p.errorClass, p.retryable, p.costStatus, p.attempts, p.durationMs], ['failed', 'CLAUDE_SEARCH_ENGINE_ERROR', 'retryable', true, 'unknown', 2, 34_000]);
    assert.deepEqual([p.diagnostics.providerCode, p.diagnostics.taskIdReturned, p.diagnostics.attemptLog.length], [40101, true, 2]);
    assert.equal(buildClaudeFailurePatch({ error: new Error('boom'), startedAt: now, now }).errorCode, CLAUDE_ERROR.UNEXPECTED);
  });
});

describe('claude metrics', () => {
  const part = (text, sections, extra = {}) => {
    const result = parseClaudeResponse(claudeResponse(sections ?? [{ type: 'text', text, annotations: null }]));
    return { status: 'succeeded', modelName: 'claude-sonnet-4-5', cost: 0.0124, costStatus: 'reported', usage: { webSearchCalls: 2 }, ...buildClaudeSuccessPatch({ result: { ...result, request: { user_prompt: 'q' } }, target: TARGET, config: cfg(), now: new Date() }), ...extra };
  };
  const doc = (n, claude) => ({ questionId: `q${n}`, position: n, status: 'succeeded', claude });

  test('mention and citation rates have their own denominators, and pages are counted once', () => {
    const docs = [
      doc(1, part(null, SECTIONS)),                                                                                                  // mentioned + cited (1 page)
      doc(2, part('ASG Eye Hospital is good.')),                                                                                     // mentioned, no sources
      doc(3, part(null, [{ type: 'text', text: 'Try Practo.', annotations: [{ title: 'Practo', url: 'https://www.practo.example/x' }] }])), // not mentioned, sources, not cited
      doc(4, { status: 'failed', errorCode: 'CLAUDE_SEARCH_ENGINE_ERROR', costStatus: 'unknown', cost: null }),
      doc(5, { status: 'skipped', errorCode: 'COST_LIMIT_REACHED' }),
    ];
    const m = computeClaudeMetrics(docs, TARGET, { costUnit: 'USD' });
    assert.deepEqual(m.questions, { planned: 5, answered: 3, failed: 1, skipped: 1, pending: 0 });
    assert.equal(m.partial, true);
    assert.deepEqual([m.brandMention.count, m.brandMention.denominator, m.brandMention.rate], [2, 3, 0.6667]);
    assert.deepEqual([m.websiteCitation.count, m.websiteCitation.denominator, m.websiteCitation.rate, m.websiteCitation.excluded], [1, 2, 0.5, 1]);
    assert.deepEqual([m.uniqueCitedPages.count, m.uniqueCitedPages.citationOccurrences], [1, 1]);
    assert.deepEqual(m.competitors.map((c) => [c.name, c.mentions.count]), [['Sankara Eye Care', 1], ['Vasan Eye Care', 0]]);
    assert.deepEqual([m.cost.amount, m.cost.unit, m.cost.unknownCount, m.model, m.webSearchCalls], [0.0372, 'USD', 0, 'claude-sonnet-4-5', 6]);
    assert.ok(m.limitations.includes('SOME_ANSWERS_HAVE_NO_SOURCE_LINKS'));
  });
  test('a rate is null (never 0) when its denominator is 0, and an unreliable brand name reports no mention rate', () => {
    const none = computeClaudeMetrics([doc(1, { status: 'failed', costStatus: 'unknown' })], TARGET);
    assert.deepEqual([none.brandMention.rate, none.websiteCitation.rate, none.cost.amount, none.cost.unit], [null, null, null, null]);
    const unreliable = computeClaudeMetrics([doc(1, part('ASG Eye Hospital is good.'))], { ...TARGET, brandMatchReliable: false });
    assert.equal(unreliable.brandMention.rate, null);
    assert.ok(unreliable.limitations.includes('BRAND_NAME_UNRELIABLE'));
  });
  test('is null for a run that did not ask Claude', () => {
    assert.equal(computeClaudeMetrics([{ questionId: 'q1', status: 'succeeded' }, { questionId: 'q2', status: 'succeeded', claude: null }], TARGET), null);
    assert.equal(computeClaudeMetrics([], TARGET), null);
  });
  test('questions still pending or running are counted as pending', () => {
    const m = computeClaudeMetrics([doc(1, part('ASG Eye Hospital is good.')), doc(2, { status: 'running' }), doc(3, { status: 'pending' })], TARGET);
    assert.deepEqual(m.questions, { planned: 3, answered: 1, failed: 0, skipped: 0, pending: 2 });
  });
});
