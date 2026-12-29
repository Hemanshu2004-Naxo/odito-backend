import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { DataForSeoService } from '../../../ranking/services/DataForSeoService.js';
import { getGoogleAioConfig, DEFAULT_MAX_RUN_COST, MAX_QUESTION_LENGTH } from '../config/googleAioConfig.js';
import { getClaudeConfig } from '../claude/claudeConfig.js';
import { buildGoogleAioRequest, RequestConfigError } from '../provider/requestBuilder.js';
import { buildClaudeRequest } from '../claude/claudeRequestBuilder.js';
import { CLAUDE_COUNTRIES, claudeCountry, cityForQuestion, claudeLocationOf } from '../claude/claudePlace.js';
import { fetchClaudeResponse } from '../claude/claudeProvider.js';
import { fetchGoogleAiOverview } from '../provider/googleAioProvider.js';
import { parseGoogleAioResponse } from '../provider/responseParser.js';
import { GOOGLE_AIO_ERROR } from '../provider/providerErrors.js';
import { createRunBudget, sumAttemptCosts, failedCostFields, heldAfter } from '../services/runBudget.js';
import { blockedQuestionReason } from '../workers/runWorker.js';
import { toClaudeEvidenceDto } from '../controllers/googleAioController.js';
import { toProfileDto } from '../../shared/questions/controllers/profileController.js';
import { normalizeBusinessProfile } from '../../shared/services/businessProfileService.js';
import { generateQuestionSet } from '../../shared/questions/services/questionGenerationService.js';
import { makeProject } from '../../shared/tests/fixtures.js';
import { aioItem, organic, serpResponse } from './fixtures.js';

const partial = (items, cost = 0.006) => serpResponse(items, { status_code: 40106, status_message: 'Task completed with partial results.', cost });
const taskError = (code) => Object.assign(new Error('x'), { isApiError: true, isTaskError: true, taskStatusCode: code, taskStatusMessage: 'x', taskCost: 0 });
const serp = { locationCode: 2840, languageCode: 'en', device: 'desktop', os: 'windows', depth: 10, loadAsyncAiOverview: true };
const ask = (steps, { env = {}, beforeRetry } = {}) => {
  let n = 0;
  const send = async () => { const s = steps[Math.min(n, steps.length - 1)]; n += 1; if (s instanceof Error) throw s; return s; };
  const run = fetchGoogleAiOverview({ question: 'Which agencies in Houston do SEO?', serp, tag: 't' }, { config: getGoogleAioConfig(env), send, sleep: async () => {}, random: () => 0, beforeRetry });
  return run.then((result) => ({ result, sends: n }), (error) => ({ error, sends: n }));
};

describe('40106 (partial results)', () => {
  test('with a usable overview it is an answer, and the stored code says it was partial', async () => {
    const { result, sends } = await ask([partial([organic, aioItem()])]);
    assert.equal(sends, 1);
    assert.deepEqual([result.aiOverview.hasContent, result.providerCode, result.cost, result.attemptLog[0].providerCode], [true, 40106, 0.006, 40106]);
  });
  test('without a usable overview it is asked exactly once more, whatever the retry setting is, then fails', async () => {
    const empty = { type: 'ai_overview', items: [], references: [] };
    for (const items of [[organic], [], [organic, empty]]) {
      for (const retries of ['0', '1', '2']) {
        const { error, sends } = await ask([partial(items)], { env: { GOOGLE_AIO_VISIBILITY_MAX_RETRIES: retries } });
        assert.deepEqual([sends, error.code, error.retryable, error.fatal], [2, GOOGLE_AIO_ERROR.PARTIAL_RESULTS, true, false], `retries=${retries}`);
        assert.equal(sumAttemptCosts(error.attemptLog).known, 0.012, 'both requests were billed');
      }
    }
  });
  test('the second request can answer: the cost covers both, and a complete page without an overview is then really "none"', async () => {
    const shown = await ask([partial([organic]), serpResponse([aioItem()], { cost: 0.006 })]);
    assert.deepEqual([shown.sends, shown.result.aiOverview.hasContent, shown.result.cost], [2, true, 0.012]);
    const none = await ask([partial([organic]), serpResponse([organic], { cost: 0.006 })]);
    assert.deepEqual([none.sends, none.result.aiOverview], [2, null]);
  });
  test('the parser never reads a partial page as "no overview"', () => {
    assert.throws(() => parseGoogleAioResponse(partial([organic])), { code: GOOGLE_AIO_ERROR.PARTIAL_RESULTS });
    assert.equal(parseGoogleAioResponse(serpResponse([organic])).aiOverview, null);
  });
  test('the real client hands 40106 over instead of throwing, and still throws the other codes with their price', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: partial([organic, aioItem()]) }));
    try {
      assert.equal((await DataForSeoService.postGoogleOrganicLiveAdvanced({ keyword: 'q' })).tasks[0].status_code, 40106);
      for (const code of [40101, 40102]) {
        post.mock.mockImplementation(async () => ({ data: serpResponse([], { status_code: code, status_message: 'x', cost: 0 }) }));
        await assert.rejects(() => DataForSeoService.postGoogleOrganicLiveAdvanced({ keyword: 'q' }), (e) => e.taskStatusCode === code && e.taskCost === 0);
      }
    } finally { mock.restoreAll(); }
  });
  test('no money for another request: the question fails after one', async () => {
    const { error, sends } = await ask([partial([organic])], { beforeRetry: async () => false });
    assert.deepEqual([sends, error.code], [1, GOOGLE_AIO_ERROR.PARTIAL_RESULTS]);
  });
});

describe('profile readiness', () => {
  const dto = (over) => toProfileDto(makeProject(over), normalizeBusinessProfile({ project: makeProject(over) }));
  const noCountry = { verified_business: null, country: null, location: null, target_city: null, seo_scope: 'national' };
  test('a profile without a country is not ready and names what is missing', () => {
    const c = dto(noCountry).completeness;
    assert.equal(c.ready, false);
    assert.ok(c.missingRequired.includes('country'));
    const ok = dto({ ...noCountry, country: 'US' }).completeness;
    assert.ok(!ok.missingRequired.includes('country'));
    assert.equal(ok.ready, ok.missingRequired.length === 0);
  });
  test('questions are refused without a country', async () => {
    const profile = normalizeBusinessProfile({ project: makeProject(noCountry) });
    await assert.rejects(() => generateQuestionSet(profile, { provider: { isAvailable: () => false } }), (e) => e.details?.code === 'PROFILE_COUNTRY_MISSING');
  });
});

describe('Claude location', () => {
  const market = { city: 'Houston', targetCities: ['Houston', 'Dallas'], countryCode: 'US' };
  test('a city question sends its own city; a country question sends only the country', () => {
    assert.equal(cityForQuestion({ text: 'Best SEO agency in Houston?' }, market), 'Houston');
    assert.equal(cityForQuestion({ text: 'Best SEO agency in dallas?' }, market), 'Dallas');
    assert.equal(cityForQuestion({ text: 'Best SEO agency in the United States?', location: null }, market), null);
    assert.equal(cityForQuestion({ text: 'Best SEO agency in Sharpstown?', location: 'Sharpstown' }, market), 'Houston', 'an area belongs to the main city');
    assert.equal(cityForQuestion({ text: 'Best SEO agency in Austin?', location: 'Austin' }, { city: 'Houston', countryCode: 'US' }), null, 'an old run does not guess');
    assert.equal(cityForQuestion({ text: 'Best SEO agency?' }, null), null);
  });
  test('an unsupported country sends neither country nor city and is labelled', () => {
    assert.equal(CLAUDE_COUNTRIES.size, 36);
    assert.equal(claudeCountry('ae'), null);
    const body = buildClaudeRequest({ question: 'Best clinic in Dubai?', countryIso: 'AE', city: 'Dubai', config: getClaudeConfig({}) });
    assert.ok(!('web_search_country_iso_code' in body) && !('web_search_city' in body));
    assert.equal(body.web_search, true);
    const c = (request) => toClaudeEvidenceDto({ status: 'succeeded', request }).searchLocation;
    assert.deepEqual(c(body), { set: false, country: null, city: null });
    assert.deepEqual(c({ web_search_country_iso_code: 'US', web_search_city: 'Houston' }), { set: true, country: 'US', city: 'Houston' });
    assert.equal(c(null), null, 'nothing is claimed without a stored request');
    assert.equal(claudeLocationOf(undefined), null);
  });
  test('the provider passes the city through', async () => {
    let sent;
    await fetchClaudeResponse({ question: 'Best agency in Houston?', countryIso: 'us', city: 'Houston' }, { config: getClaudeConfig({}), send: async (b) => { sent = b; return { tasks: [{ status_code: 20000, cost: 0.01, result: [{ items: [{ type: 'message', sections: [{ type: 'text', text: 'A.' }] }] }] }] }; }, sleep: async () => {} });
    assert.deepEqual([sent.web_search_country_iso_code, sent.web_search_city], ['US', 'Houston']);
  });
});

describe('cost cap', () => {
  test('is on by default and cannot be switched off', () => {
    assert.equal(DEFAULT_MAX_RUN_COST, 0.4);
    for (const v of [undefined, '', '0', '-1', 'abc']) assert.equal(getGoogleAioConfig({ GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: v }).maxRunCost, 0.4, String(v));
    assert.equal(getGoogleAioConfig({ GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: '0.2' }).maxRunCost, 0.2);
    assert.equal(getGoogleAioConfig({}).callReserve, 0.008);
    assert.ok(getGoogleAioConfig({ GOOGLE_AIO_VISIBILITY_DEPTH: '30' }).callReserve > 0.008);
  });
  test('a reservation counts at once and is settled to the real price', () => {
    const b = createRunBudget({ cap: 0.1, committed: 0.02 });
    assert.equal(b.tryReserve(0.04), true);
    assert.equal(b.tryReserve(0.04), true);
    assert.equal(b.tryReserve(0.04), false, '0.14 would pass the cap although nothing is paid yet');
    b.settle(0.04, 0.01);
    assert.equal(b.committed, 0.07);
    assert.equal(b.tryReserve(0.03), true, 'exactly the cap is allowed');
  });
  test('a request without a known price keeps its reservation; a free failure does not', () => {
    assert.equal(heldAfter({ attemptLog: [{ cost: null }], finalCost: null, savedCost: undefined, reserve: 0.008 }), 0.008);
    assert.equal(heldAfter({ attemptLog: [{ cost: 0 }, { cost: 0.006 }], finalCost: 0.006, savedCost: 0.006, reserve: 0.008 }), 0);
    assert.deepEqual(failedCostFields({ attemptLog: [{ cost: 0 }, { cost: 0 }] }, 'USD'), { cost: 0, costUnit: 'USD', costStatus: 'reported' });
    assert.deepEqual(failedCostFields({ attemptLog: [{ cost: null }] }, 'USD'), { costStatus: 'unknown' });
  });
  test('money is reserved before every repeated request', async () => {
    let asked = 0;
    const { sends } = await ask([taskError(40101), serpResponse([organic])], { beforeRetry: async () => { asked += 1; return true; } });
    assert.deepEqual([sends, asked], [2, 1]);
  });
});

describe('question length', () => {
  test('500 characters fit everywhere, 501 nowhere', () => {
    assert.equal(MAX_QUESTION_LENGTH, 500);
    const ok = 'a'.repeat(500); const long = 'a'.repeat(501);
    assert.equal(buildGoogleAioRequest({ question: ok, serp, tag: 't' }).keyword.length, 500);
    assert.throws(() => buildGoogleAioRequest({ question: long, serp, tag: 't' }), (e) => e instanceof RequestConfigError && e.code === 'QUESTION_TOO_LONG');
    assert.equal(buildClaudeRequest({ question: ok, config: getClaudeConfig({}) }).user_prompt.length, 500);
    assert.throws(() => buildClaudeRequest({ question: long, config: getClaudeConfig({}) }), (e) => e.code === 'QUESTION_TOO_LONG');
    assert.equal(blockedQuestionReason(long, { brandNames: [], competitors: [] }), 'QUESTION_TOO_LONG', 'stopped before any money is reserved');
  });
});
