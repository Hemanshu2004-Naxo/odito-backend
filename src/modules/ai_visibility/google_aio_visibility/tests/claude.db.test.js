import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import GoogleAioRun from '../models/GoogleAioRun.js';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';
import AiVisibilityQuestionSet from '../../shared/questions/models/AiVisibilityQuestionSet.js';
import * as runs from '../services/runService.js';
import { startManualRun } from '../services/startRunService.js';
import { retryFailedQuestions } from '../services/retryFailedService.js';
import { reanalyseRun } from '../services/reanalyseService.js';
import { computeClaudeMetrics } from '../claude/claudeMetrics.js';
import { processClaimedRun } from '../workers/runWorker.js';
import { fetchGoogleAiOverview } from '../provider/googleAioProvider.js';
import { fetchClaudeResponse } from '../claude/claudeProvider.js';
import { getGoogleAioConfig } from '../config/googleAioConfig.js';
import { getClaudeConfig } from '../claude/claudeConfig.js';
import { toEvidenceDto, toOverviewDto, toSummaryDto } from '../controllers/googleAioController.js';
import { generateQuestionSet } from '../../shared/questions/services/questionGenerationService.js';
import { makeProfile } from '../../shared/tests/fixtures.js';
import { connectTestDb, disconnectTestDb, dropTestCollections } from '../../shared/tests/testDb.js';
import { aioItem, organic, serpResponse } from './fixtures.js';

/**
 * The Claude add-on end to end through the REAL worker, providers (request building, retries, classification, parsing), analysis and
 * metrics. Only the two HTTP sends are scripted. No paid request is made. Self-skips when MongoDB is not reachable.
 */
const COLLECTIONS = ['google_aio_visibility_runs', 'google_aio_visibility_evidence', 'ai_visibility_question_sets'];
let up = false;
before(async () => {
  up = await connectTestDb();
  if (up) await Promise.all([GoogleAioRun.syncIndexes(), GoogleAioEvidence.syncIndexes(), AiVisibilityQuestionSet.syncIndexes()]);
});
after(async () => { if (up) await dropTestCollections(COLLECTIONS); await disconnectTestDb(); });
beforeEach(async () => { if (up) await dropTestCollections(COLLECTIONS); });

const oid = () => new mongoose.Types.ObjectId();
const ENV = { GOOGLE_AIO_VISIBILITY_ENABLED: 'true', GOOGLE_AIO_VISIBILITY_METHOD: 'live', GOOGLE_AIO_VISIBILITY_MAX_CONCURRENT_QUESTIONS: '2', GOOGLE_AIO_VISIBILITY_MAX_RETRIES: '1', GOOGLE_AIO_VISIBILITY_LEASE_MS: '60000' };
const cfg = (o = {}) => getGoogleAioConfig({ ...ENV, ...o });
const ccfg = (o = {}) => getClaudeConfig({ ...ENV, ...o });
const LOCATIONS = [{ location_code: 1007740, location_name: 'Nashik,Maharashtra,India', country_iso_code: 'IN', location_type: 'City' }];
const nashik = { project: { verified_business: { placeId: 'p1', name: 'ASG Eye Hospital', city: 'Nashik', state: 'Maharashtra', countryCode: 'IN' }, target_city: 'Nashik', location_source: 'user_entered', location: 'Nashik, Maharashtra' } };
const profileFor = (projectId) => ({ ...makeProfile(nashik), projectId: String(projectId) });

async function queuedRun({ includeClaude = false, claudeConfig = ccfg(), config = cfg() } = {}) {
  const projectId = oid();
  const g = await generateQuestionSet(profileFor(projectId), { provider: { isAvailable: () => false } });
  await AiVisibilityQuestionSet.create({ projectId, version: 1, status: 'approved', profileHash: g.profileHash, generatorVersion: g.generatorVersion, inputs: g.inputs, language: g.language, generatedBy: g.generatedBy, questions: g.questions });
  const res = await startManualRun({ projectId, userId: oid(), includeClaude }, { config, claudeConfig, buildProfile: async (id) => profileFor(id), loadLocations: async () => LOCATIONS, emit: () => {}, kick: () => {} });
  assert.equal(res.scheduled, true);
  const claimed = await runs.claimRun({ runId: res.run._id, workerId: 'worker-A', config });
  return { projectId, claimed, started: res.run };
}

const taskError = (code, message) => Object.assign(new Error(`DataForSEO task error: ${message} (code ${code})`), { isApiError: true, isTaskError: true, taskStatusCode: code, taskStatusMessage: message, taskId: '09281234-5678-0000-0000-abcdefabcdef' });

/** Google: plan[position] = per-attempt outcomes ('aio' | 'none' | Error). */
function googleScript(run, plan = {}) {
  const sends = new Map();
  const positionOf = new Map(run.questionSnapshot.map((q, i) => [q.text, i + 1]));
  const send = async (body) => {
    const pos = positionOf.get(body.keyword);
    const n = (sends.get(pos) || 0) + 1;
    sends.set(pos, n);
    const script = plan[pos] || ['aio'];
    const step = script[Math.min(n, script.length) - 1];
    if (step instanceof Error) throw step;
    return step === 'none' ? serpResponse([organic]) : serpResponse([organic, aioItem()]);
  };
  return { sends, fetch: (input, o) => fetchGoogleAiOverview(input, { ...o, send, sleep: async () => {}, random: () => 0 }) };
}

/** Claude: plan[position] = per-attempt outcomes ('owned' | 'plain' | Error). */
function claudeScript(run, plan = {}, { config = ccfg(), searchResults } = {}) {
  const sends = new Map();
  const positionOf = new Map(run.questionSnapshot.map((q, i) => [q.text, i + 1]));
  const answer = (kind) => ({
    status_code: 20000, status_message: 'Ok.', cost: 0.0124,
    tasks: [{ id: '11201234-1234-0000-0000-abcdef012345', status_code: 20000, cost: 0.0124, result: [{ model_name: 'claude-haiku-5-5', input_tokens: 900, output_tokens: 400, web_search_calls: 1, datetime: '2026-11-21 06:30:00 +00:00', ...(searchResults !== undefined ? { search_results: searchResults } : {}), items: [{ type: 'message', sections: kind === 'owned'
      ? [{ type: 'text', text: 'ASG Eye Hospital is a good option in Nashik.', annotations: [{ title: 'ASG', url: `https://${run.target?.targetHost || 'asgeye.example'}/nashik` }, { title: 'Practo', url: 'https://www.practo.example/nashik' }] }]
      : [{ type: 'text', text: 'Try Sankara Eye Care.', annotations: [{ title: 'Practo', url: 'https://www.practo.example/nashik' }] }] }] }] }],
  });
  const send = async (body) => {
    const pos = positionOf.get(body.user_prompt);
    const n = (sends.get(pos) || 0) + 1;
    sends.set(pos, n);
    const script = plan[pos] || ['owned'];
    const step = script[Math.min(n, script.length) - 1];
    if (step instanceof Error) throw step;
    return answer(step);
  };
  return { sends, fetchClaude: (input, o) => fetchClaudeResponse(input, { ...o, config: o?.config || config, send, sleep: async () => {}, random: () => 0 }) };
}

function workerDeps({ google, claude, config = cfg(), claudeConfig = ccfg() }) {
  return { config, claudeConfig, workerId: 'worker-A', fetch: google.fetch, fetchClaude: claude?.fetchClaude, emit: () => {}, buildProfile: async (id) => profileFor(id) };
}
const docsOf = (runId) => GoogleAioEvidence.find({ runId }).sort({ position: 1 }).lean();

describe('starting a run with Claude', () => {
  test('is opt-in: only an explicit includeClaude queues a Claude run, and the policy records what will be asked', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const off = await queuedRun();
    assert.equal(off.started.options.claude, false);
    assert.equal(off.started.policy.claude, null);
    await dropTestCollections(COLLECTIONS);
    const on = await queuedRun({ includeClaude: true });
    assert.equal(on.started.options.claude, true);
    assert.deepEqual([on.started.policy.claude.model, on.started.policy.claude.webSearch, on.started.policy.claude.endpoint], ['claude-haiku-5-5', true, 'ai_optimization/claude/llm_responses/live']);
    assert.equal(toSummaryDto(on.started).options.claude, true);
  });

  test('when the operator has switched Claude off, the run is a Google-only run', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { started } = await queuedRun({ includeClaude: true, claudeConfig: ccfg({ GOOGLE_AIO_CLAUDE_ENABLED: 'false' }) });
    assert.equal(started.options.claude, false);
  });
});

describe('a run that also asks Claude', () => {
  test('asks each of the five questions once, stores both answers, and keeps Google and Claude figures apart', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    const google = googleScript(claimed);
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google, claude })), 'completed');

    const docs = await docsOf(claimed._id);
    assert.deepEqual(docs.map((d) => d.status), Array(5).fill('succeeded'));
    assert.deepEqual(docs.map((d) => d.claude.status), Array(5).fill('succeeded'));
    assert.ok(docs.every((d) => d.claude.attempts === 1 && d.claude.text && d.claude.modelName === 'claude-haiku-5-5' && d.claude.cost === 0.0124 && d.claude.costStatus === 'reported'));
    assert.deepEqual([...claude.sends.values()], [1, 1, 1, 1, 1], 'one Claude request per question');
    assert.ok(docs.every((d) => d.claude.request.web_search_country_iso_code === 'IN' && !JSON.stringify(d.claude.request).includes(d.questionText)), 'country steers the search; the prompt is not stored in the request metadata');

    const run = await GoogleAioRun.findById(claimed._id).lean();
    assert.equal(run.status, 'completed');
    assert.equal(run.progress.stage, 'completed');
    assert.equal(run.metrics.aiOverview.count, 5, 'the Google figures are as they always were');
    assert.equal(run.metrics.claude.questions.answered, 5);
    assert.deepEqual([run.metrics.claude.brandMention.count, run.metrics.claude.brandMention.denominator, run.metrics.claude.websiteCitation.count], [5, 5, 5], 'every scripted answer names the business and links its site');
    assert.deepEqual([run.metrics.claude.model, run.metrics.claude.cost.amount, run.metrics.claude.webSearchCalls], ['claude-haiku-5-5', 0.062, 5]);
    assert.equal(run.totalCost.amount, 0.056, 'the run totalCost stays the Google cost; Claude has its own');

    const dto = toEvidenceDto(docs[0], { detail: true });
    assert.equal(dto.claude.status, 'succeeded');
    assert.equal(typeof dto.claude.text, 'string');
    assert.equal(dto.claude.references.length, 2);
    assert.equal(dto.claude.usage.webSearchCalls, 1);
    assert.equal(toOverviewDto(run).claude.questions.answered, 5);
    assert.equal(toEvidenceDto(docs[0]).claude.text, undefined, 'the list view carries no answer text');
  });

  test('a Claude failure is recorded on that question only: the run still finishes as Google says, and the other answers are kept', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    const google = googleScript(claimed);
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }, { 2: [taskError(40101, 'Internal SE server error.')] });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google, claude })), 'completed');
    const docs = await docsOf(claimed._id);
    assert.deepEqual(docs.map((d) => d.claude.status), ['succeeded', 'failed', 'succeeded', 'succeeded', 'succeeded']);
    assert.deepEqual([docs[1].claude.errorCode, docs[1].claude.errorClass, docs[1].claude.retryable, docs[1].claude.costStatus, docs[1].claude.attempts], ['CLAUDE_SEARCH_ENGINE_ERROR', 'retryable', true, 'unknown', 2]);
    assert.equal(docs[1].claude.diagnostics.providerCode, 40101);
    assert.equal(docs[1].status, 'succeeded', 'Google for that question is untouched');
    const run = await GoogleAioRun.findById(claimed._id).lean();
    assert.deepEqual([run.status, run.failureCode, run.questionStats.succeeded, run.questionStats.failed], ['completed', null, 5, 0]);
    assert.deepEqual([run.metrics.claude.questions.answered, run.metrics.claude.questions.failed, run.metrics.claude.partial], [4, 1, true]);
  });

  test('Claude is still asked a question whose Google request failed (it is a separate platform)', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    const google = googleScript(claimed, { 3: [taskError(40101, 'Internal SE server error.')] });
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google, claude })), 'partial');
    const docs = await docsOf(claimed._id);
    assert.equal(docs[2].status, 'failed');
    assert.equal(docs[2].claude.status, 'succeeded');
    assert.equal(claude.sends.get(3), 1);
  });

  test('a run that did not ask Claude never calls it and has no Claude figures', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: false });
    let called = 0;
    const claude = { fetchClaude: async () => { called += 1; throw new Error('must not be called'); } };
    assert.equal(await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude })), 'completed');
    assert.equal(called, 0);
    const docs = await docsOf(claimed._id);
    assert.ok(docs.every((d) => d.claude == null));
    const run = await GoogleAioRun.findById(claimed._id).lean();
    assert.equal(run.metrics.claude, undefined);
    assert.equal(toOverviewDto(run).claude, null);
    assert.equal(toEvidenceDto(docs[0]).claude, null);
  });

  test('an account error from Claude stops further Claude requests (same account) but never fails the Google results', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const claudeConfig = ccfg({ GOOGLE_AIO_CLAUDE_MAX_CONCURRENT: '1' });
    const { claimed } = await queuedRun({ includeClaude: true, claudeConfig });
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }, { 1: [taskError(40200, 'Payment required')] }, { config: claudeConfig });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude, claudeConfig })), 'completed');
    const docs = await docsOf(claimed._id);
    assert.equal(docs[0].claude.status, 'failed');
    assert.equal(docs[0].claude.errorCode, 'CLAUDE_INSUFFICIENT_CREDITS');
    assert.deepEqual(docs.slice(1).map((d) => [d.claude.status, d.claude.errorCode, d.claude.skipCause]), Array(4).fill(['skipped', 'NOT_SENT_PROVIDER_ACCOUNT_ERROR', 'CLAUDE_INSUFFICIENT_CREDITS']));
    assert.equal([...claude.sends.values()].reduce((a, b) => a + b, 0), 1, 'only the first request was sent');
    assert.ok(docs.every((d) => d.status === 'succeeded'));
  });

  test('the run cost guard covers Claude too: once the known cost is reached, no Claude question is sent', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const env = { GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: '0.05' };
    const config = cfg(env);
    const claudeConfig = ccfg(env);
    const { claimed } = await queuedRun({ includeClaude: true, config, claudeConfig });
    const claude = claudeScript(claimed, {}, { config: claudeConfig });
    await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude, config, claudeConfig }));
    const docs = await docsOf(claimed._id);
    assert.ok(docs.every((d) => d.claude.status === 'skipped' && d.claude.errorCode === 'COST_LIMIT_REACHED'), docs.map((d) => `${d.claude.status}:${d.claude.errorCode}`).join());
    assert.equal(claude.sends.size, 0);
  });

  test('cancelling the run records the unsent Claude questions as skipped, never pending', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    await GoogleAioRun.updateOne({ _id: claimed._id }, { $set: { cancelRequested: true } });
    const claude = claudeScript(claimed);
    assert.equal(await processClaimedRun({ ...claimed, cancelRequested: true }, workerDeps({ google: googleScript(claimed), claude })), 'cancelled');
    const docs = await docsOf(claimed._id);
    assert.ok(docs.every((d) => d.claude.status === 'skipped' && d.claude.errorCode === 'RUN_CANCELLED'));
    assert.equal(claude.sends.size, 0);
  });

  test('a run queued for Claude but started after the operator switched it off records that, and sends nothing', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    const off = ccfg({ GOOGLE_AIO_CLAUDE_ENABLED: 'false' });
    const claude = claudeScript(claimed, {}, { config: off });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude, claudeConfig: off })), 'completed');
    const docs = await docsOf(claimed._id);
    assert.ok(docs.every((d) => d.claude.status === 'skipped' && d.claude.errorCode === 'CLAUDE_DISABLED'));
    assert.equal(claude.sends.size, 0);
  });
});

describe('retrying failed Claude questions', () => {
  test('re-asks ONLY the failed Claude question (even on a completed run), keeps the failure in its history, and never re-asks answered ones', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, claimed } = await queuedRun({ includeClaude: true });
    const google = googleScript(claimed);
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }, { 2: [taskError(40101, 'Internal SE server error.')] });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google, claude })), 'completed');
    const googleSendsBefore = [...google.sends.values()].reduce((a, b) => a + b, 0);

    const retry = await retryFailedQuestions({ projectId, runId: claimed._id }, { config: cfg(), emit: () => {}, kick: () => {} });
    assert.equal(retry.scheduled, true);
    assert.deepEqual([retry.retried, retry.retriedClaude], [[], [claimed.questionSnapshot[1].questionId]]);
    let docs = await docsOf(claimed._id);
    assert.deepEqual(docs.map((d) => d.claude.status), ['succeeded', 'pending', 'succeeded', 'succeeded', 'succeeded']);
    assert.equal(docs[1].claude.retryHistory.length, 1);
    assert.equal(docs[1].claude.retryHistory[0].errorCode, 'CLAUDE_SEARCH_ENGINE_ERROR');

    const second = await runs.claimRun({ runId: claimed._id, workerId: 'worker-A', config: cfg() });
    const claude2 = claudeScript({ ...second, target: { targetHost: 'asgeye.example' } });
    assert.equal(await processClaimedRun(second, workerDeps({ google, claude: claude2 })), 'completed');
    docs = await docsOf(claimed._id);
    assert.deepEqual(docs.map((d) => d.claude.status), Array(5).fill('succeeded'));
    assert.deepEqual([...claude2.sends.keys()], [2], 'only question 2 was asked to Claude again');
    assert.equal([...google.sends.values()].reduce((a, b) => a + b, 0), googleSendsBefore, 'Google was not asked again');
    const run = await GoogleAioRun.findById(claimed._id).lean();
    assert.equal(run.metrics.claude.questions.answered, 5);
    assert.equal(run.retryCount, 1);
  });

  test('a completed run with nothing failed is not retryable', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, claimed } = await queuedRun({ includeClaude: true });
    await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude: claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }) }));
    const retry = await retryFailedQuestions({ projectId, runId: claimed._id }, { config: cfg(), emit: () => {}, kick: () => {} });
    assert.deepEqual([retry.scheduled, retry.reason], [false, 'RUN_NOT_RETRYABLE']);
  });
});

describe('recovery', () => {
  test('a Claude question a dead worker left running is asked again by the next owner, and answered ones are not', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    const google = googleScript(claimed);
    const first = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } });
    await processClaimedRun(claimed, workerDeps({ google, claude: first }));
    // simulate a crash after Google settled and Claude answered 1-3, with question 4 in flight and 5 not started
    await GoogleAioEvidence.updateOne({ runId: claimed._id, position: 4 }, { $set: { 'claude.status': 'running', 'claude.lockedBy': 'dead-worker', 'claude.text': null, 'claude.cost': null } });
    await GoogleAioEvidence.updateOne({ runId: claimed._id, position: 5 }, { $set: { 'claude.status': 'pending', 'claude.text': null, 'claude.cost': null } });
    await GoogleAioRun.updateOne({ _id: claimed._id }, { $set: { status: 'running', lockedBy: 'dead-worker', 'lease.expiresAt': new Date(Date.now() - 1000), attempts: 1, completedAt: null } });

    const reclaimed = await runs.claimRun({ runId: claimed._id, workerId: 'worker-B', config: cfg() });
    assert.ok(reclaimed);
    const second = claudeScript({ ...reclaimed, target: { targetHost: 'asgeye.example' } });
    assert.equal(await processClaimedRun(reclaimed, { ...workerDeps({ google, claude: second }), workerId: 'worker-B' }), 'completed');
    const docs = await docsOf(claimed._id);
    assert.deepEqual(docs.map((d) => d.claude.status), Array(5).fill('succeeded'));
    assert.deepEqual([...second.sends.keys()].sort(), [4, 5], 'only the two unfinished questions were asked');
  });
});

describe('re-analysing a finished run', () => {
  const KRISHNA = ['ASG Krishna Eye Centre | An ASG Eye Hospital', 'ASG Krishna Eye Centre'];

  test('counts a mention of the shorter name the domain confirms, from the stored text, without any request or change to status and cost', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, claimed } = await queuedRun({ includeClaude: true });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude: claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }) })), 'completed');
    // the run was measured against the long listing name; Claude wrote the shorter one
    await GoogleAioRun.updateOne({ _id: claimed._id }, { $set: { target: { brandNames: KRISHNA, brandMatchReliable: true, competitors: [], targetHost: 'krishnaeyecentre.com', ownedHosts: ['krishnaeyecentre.com'] } } });
    await GoogleAioEvidence.updateMany({ runId: claimed._id }, { $set: { 'claude.text': 'Krishna Eye Centre is a good option in Parel.', 'claude.markdown': 'Krishna Eye Centre is a good option in Parel.' } });
    const before = await GoogleAioRun.findById(claimed._id).lean();

    const res = await reanalyseRun({ runId: claimed._id, projectId });
    assert.equal(res.ok, true);
    assert.deepEqual(res.brandNames, [...KRISHNA, 'Krishna Eye Centre']);
    assert.equal(res.after.claude, 5, 'every stored Claude answer names the business');
    const run = await GoogleAioRun.findById(claimed._id).lean();
    assert.equal(run.metrics.claude.brandMention.count, 5);
    assert.equal(run.metrics.claude.brandMention.rate, 1);
    assert.ok(run.target.brandNames.includes('Krishna Eye Centre'));
    assert.ok(run.reanalysedAt instanceof Date);
    assert.deepEqual([run.status, run.totalCost.amount, run.metrics.claude.cost.amount, run.metrics.claude.questions.answered], [before.status, before.totalCost.amount, before.metrics.claude.cost.amount, 5]);
    const docs = await docsOf(claimed._id);
    assert.ok(docs.every((d) => d.claude.analysis.mention.mentioned === true && d.claude.text.startsWith('Krishna Eye Centre')), 'only the analysis changed, never the stored answer');
  });

  test('refuses a run that is not finished, belongs to another project or does not exist', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, claimed } = await queuedRun({ includeClaude: true });
    assert.deepEqual(await reanalyseRun({ runId: claimed._id, projectId }), { ok: false, reason: 'RUN_NOT_FINISHED' });
    await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude: claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }) }));
    assert.deepEqual(await reanalyseRun({ runId: claimed._id, projectId: oid() }), { ok: false, reason: 'RUN_NOT_FOUND' });
    assert.deepEqual(await reanalyseRun({ runId: 'nope' }), { ok: false, reason: 'RUN_NOT_FOUND' });
  });
});

describe('pages Claude found (not cited)', () => {
  const FOUND = [
    { title: 'Practo', url: 'https://www.practo.example/nashik', date: '2026-08-04 07:30:23 +00:00', snippet: 'Clinics in Nashik' }, // also cited by the scripted answers
    { title: 'Lybrate clinic page', url: 'https://www.lybrate.example/nashik/clinic', date: null, snippet: null },
    { title: 'Lybrate clinic page', url: 'https://lybrate.example/nashik/clinic/', date: null, snippet: null }, // duplicate
    { title: 'bad', url: 'javascript:alert(1)' },
    'garbage',
  ];

  test('are stored on each answer next to the cited sources, with the raw list, and change no figure', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { claimed } = await queuedRun({ includeClaude: true });
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } }, {}, { searchResults: FOUND });
    assert.equal(await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude })), 'completed');
    const docs = await docsOf(claimed._id);
    for (const d of docs) {
      assert.deepEqual(d.claude.searchResults.map((p) => p.host), ['practo.example', 'lybrate.example']);
      assert.equal(d.claude.searchResultsRejected, 2);
      assert.equal(d.claude.rawSearchResults.length, 5 - 1, 'the raw list keeps every object entry (the string is not a plain record)');
      assert.deepEqual(d.claude.references.map((r) => r.host), ['asgeye.example', 'practo.example'], 'cited sources are only the annotations');
    }
    const run = await GoogleAioRun.findById(claimed._id).lean();
    assert.deepEqual([run.metrics.claude.websiteCitation.count, run.metrics.claude.uniqueCitedPages.citationOccurrences, run.metrics.claude.brandMention.count], [5, 5, 5]);
    // the same run computed with the found pages stripped gives the same figures
    const stripped = docs.map((d) => ({ ...d, claude: { ...d.claude, searchResults: undefined, rawSearchResults: undefined } }));
    assert.deepEqual(computeClaudeMetrics(stripped, run.target, { costUnit: 'USD' }), run.metrics.claude);
    const dto = toEvidenceDto(docs[0], { detail: true });
    assert.deepEqual([dto.claude.pagesFound.total, dto.claude.pagesFound.alsoCited, dto.claude.pagesFound.items.map((p) => p.domain)], [2, 1, ['lybrate.example']]);
  });

  test('an answer without search_results is recorded as "none found", and a record from before this existed stays "unknown" and still analyses', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, claimed } = await queuedRun({ includeClaude: true });
    const claude = claudeScript({ ...claimed, target: { targetHost: 'asgeye.example' } });
    await processClaimedRun(claimed, workerDeps({ google: googleScript(claimed), claude }));
    let docs = await docsOf(claimed._id);
    assert.deepEqual(docs[0].claude.searchResults, []);
    assert.deepEqual(toEvidenceDto(docs[0], { detail: true }).claude.pagesFound, { total: 0, alsoCited: 0, items: [] });
    // simulate a record captured before the field existed
    await GoogleAioEvidence.updateMany({ runId: claimed._id }, { $unset: { 'claude.searchResults': '', 'claude.rawSearchResults': '' } });
    docs = await docsOf(claimed._id);
    assert.equal(docs[0].claude.searchResults, undefined);
    assert.equal(toEvidenceDto(docs[0], { detail: true }).claude.pagesFound, null);
    const res = await reanalyseRun({ runId: claimed._id, projectId });
    assert.equal(res.ok, true, 'existing calculations still run on a historical record');
    assert.equal((await GoogleAioRun.findById(claimed._id).lean()).metrics.claude.questions.answered, 5);
  });
});
