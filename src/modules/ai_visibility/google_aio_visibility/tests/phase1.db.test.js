import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import GoogleAioRun from '../models/GoogleAioRun.js';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';
import AiVisibilityQuestionSet from '../../shared/questions/models/AiVisibilityQuestionSet.js';
import * as runs from '../services/runService.js';
import * as evidence from '../services/evidenceService.js';
import { startManualRun } from '../services/startRunService.js';
import { retryFailedQuestions } from '../services/retryFailedService.js';
import { processClaimedRun } from '../workers/runWorker.js';
import { fetchGoogleAiOverview } from '../provider/googleAioProvider.js';
import { fetchClaudeResponse } from '../claude/claudeProvider.js';
import { getGoogleAioConfig } from '../config/googleAioConfig.js';
import { getClaudeConfig } from '../claude/claudeConfig.js';
import { toDetailDto, toEvidenceDto, toOverviewDto } from '../controllers/googleAioController.js';
import { generateQuestionSet } from '../../shared/questions/services/questionGenerationService.js';
import { makeProfile } from '../../shared/tests/fixtures.js';
import { connectTestDb, disconnectTestDb, dropTestCollections } from '../../shared/tests/testDb.js';
import { aioItem, organic, serpResponse } from './fixtures.js';

/** Cost cap, partial results, Claude location and old runs, through the REAL worker. Only the HTTP sends are scripted: nothing is paid. */
const COLLECTIONS = ['google_aio_visibility_runs', 'google_aio_visibility_evidence', 'ai_visibility_question_sets'];
let up = false;
before(async () => {
  up = await connectTestDb();
  if (up) await Promise.all([GoogleAioRun.syncIndexes(), GoogleAioEvidence.syncIndexes(), AiVisibilityQuestionSet.syncIndexes()]);
});
after(async () => { if (up) await dropTestCollections(COLLECTIONS); await disconnectTestDb(); });
beforeEach(async () => { if (up) await dropTestCollections(COLLECTIONS); });

const oid = () => new mongoose.Types.ObjectId();
const ENV = { GOOGLE_AIO_VISIBILITY_ENABLED: 'true', GOOGLE_AIO_VISIBILITY_METHOD: 'live', GOOGLE_AIO_VISIBILITY_MAX_CONCURRENT_QUESTIONS: '5', GOOGLE_AIO_VISIBILITY_MAX_RETRIES: '1', GOOGLE_AIO_VISIBILITY_LEASE_MS: '60000' };
const cfg = (o = {}) => getGoogleAioConfig({ ...ENV, ...o });
const ccfg = (o = {}) => getClaudeConfig({ ...ENV, ...o });
const nashik = { project: { verified_business: { placeId: 'p1', name: 'ASG Eye Hospital', city: 'Nashik', state: 'Maharashtra', countryCode: 'IN' }, target_city: 'Nashik', location_source: 'user_entered', location: 'Nashik, Maharashtra' } };
const profileFor = (id) => ({ ...makeProfile(nashik), projectId: String(id) });
const LOCATIONS = [{ location_code: 1007740, location_name: 'Nashik,Maharashtra,India', country_iso_code: 'IN', location_type: 'City' }];

async function queued({ includeClaude = false, config = cfg() } = {}) {
  const projectId = oid();
  const g = await generateQuestionSet(profileFor(projectId), { provider: { isAvailable: () => false } });
  await AiVisibilityQuestionSet.create({ projectId, version: 1, status: 'approved', profileHash: g.profileHash, generatorVersion: g.generatorVersion, inputs: g.inputs, language: g.language, generatedBy: g.generatedBy, questions: g.questions });
  const res = await startManualRun({ projectId, userId: oid(), includeClaude }, { config, claudeConfig: ccfg(), buildProfile: async (id) => profileFor(id), loadLocations: async () => LOCATIONS, emit: () => {}, kick: () => {} });
  return { projectId, run: await runs.claimRun({ runId: res.run._id, workerId: 'A', config }) };
}
const taskError = (code, cost = 0) => Object.assign(new Error('x'), { isApiError: true, isTaskError: true, taskStatusCode: code, taskStatusMessage: 'x', taskCost: cost });
/** plan(callNumber, body) -> a response or an Error; every send waits a moment so parallel questions really overlap. */
function sender(plan) {
  const bodies = [];
  const send = async (body) => { bodies.push(body); const s = plan(bodies.length, body); await new Promise((r) => { setTimeout(r, 20); }); if (s instanceof Error) throw s; return s; };
  return { bodies, send };
}
const claudeOk = () => ({ status_code: 20000, tasks: [{ id: 'x', status_code: 20000, cost: 0.0124, result: [{ model_name: 'claude-haiku-5-5', web_search_calls: 1, items: [{ type: 'message', sections: [{ type: 'text', text: 'ASG Eye Hospital.', annotations: [{ title: 'P', url: 'https://p.example/' }] }] }] }] }] });
const deps = ({ google, claude, config = cfg(), workerId = 'A' }) => ({
  config, claudeConfig: ccfg(), workerId, emit: () => {}, buildProfile: async (id) => profileFor(id),
  fetch: (i, o) => fetchGoogleAiOverview(i, { ...o, send: google.send, sleep: async () => {}, random: () => 0 }),
  fetchClaude: (i, o) => fetchClaudeResponse(i, { ...o, send: claude.send, sleep: async () => {}, random: () => 0 }),
});
const docsOf = (runId) => GoogleAioEvidence.find({ runId }).sort({ position: 1 }).lean();
const ok = (items = [organic, aioItem()], task = {}) => serpResponse(items, { cost: 0.006, ...task });

describe('cost cap in a real run', () => {
  test('five questions in parallel never reserve past the cap', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { run } = await queued();
    const google = sender(() => ok());
    assert.equal(await processClaimedRun(run, deps({ google, config: cfg({ GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: '0.02' }) })), 'partial');
    assert.equal(google.bodies.length, 2, '3 x 0.008 would pass 0.02');
    const docs = await docsOf(run._id);
    assert.equal(docs.filter((d) => d.errorCode === 'COST_LIMIT_REACHED').length, 3);
    assert.equal(await evidence.committedCost({ runId: run._id }), 0.012, 'settled to the real price');
  });

  test('the reservation is in the database before the request is sent, and survives a crash into the next worker', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { run } = await queued();
    await evidence.ensureEvidence({ run });
    const [first] = await docsOf(run._id);
    await evidence.claimQuestion({ runId: run._id, questionId: first.questionId, workerId: 'dead', hold: 0.008 });
    assert.equal(await evidence.committedCost({ runId: run._id }), 0.008);
    let atSend = null;
    const google = { bodies: 0, send: async () => { google.bodies += 1; atSend ??= await evidence.committedCost({ runId: run._id }); return ok(); } };
    const config = cfg({ GOOGLE_AIO_VISIBILITY_MAX_CONCURRENT_QUESTIONS: '1', GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: '0.02' });
    await processClaimedRun(run, deps({ google, config }));
    assert.equal(atSend, 0.016, 'the dead worker\'s 0.008 plus this request');
    assert.equal(google.bodies, 1, 'only one more request fits');
  });

  test('a timeout keeps its money held; a free provider failure does not', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { run } = await queued();
    const timeout = Object.assign(new Error('timeout of 90000ms exceeded'), { code: 'ECONNABORTED', isAxiosError: true });
    const firstText = run.questionSnapshot[0].text; const secondText = run.questionSnapshot[1].text;
    const google = sender((n, b) => (b.keyword === firstText ? timeout : b.keyword === secondText ? taskError(40101) : ok()));
    await processClaimedRun(run, deps({ google }));
    const docs = await docsOf(run._id);
    assert.deepEqual([docs[0].status, docs[0].cost, docs[0].costStatus, docs[0].costHeld], ['failed', null, 'unknown', 0.016]);
    assert.deepEqual([docs[1].status, docs[1].cost, docs[1].costStatus, docs[1].costHeld], ['failed', 0, 'reported', 0]);
  });

  test('retrying keeps counting what the failed round cost', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, run } = await queued();
    const text = run.questionSnapshot[0].text;
    const google = sender((n, b) => (b.keyword === text ? ok([organic], { status_code: 40106 }) : ok()));
    assert.equal(await processClaimedRun(run, deps({ google })), 'partial');
    let [d] = await docsOf(run._id);
    assert.deepEqual([d.status, d.errorCode, d.cost, toEvidenceDto(d).observation], ['failed', 'GOOGLE_AIO_PARTIAL_RESULTS', 0.012, 'request_failed']);
    assert.equal(google.bodies.filter((b) => b.keyword === text).length, 2, 'retried once');
    const before = await evidence.committedCost({ runId: run._id });
    assert.equal((await retryFailedQuestions({ projectId, runId: run._id }, { config: cfg(), emit: () => {}, kick: () => {} })).scheduled, true);
    [d] = await docsOf(run._id);
    assert.deepEqual([d.status, d.cost, d.costHeld], ['pending', null, 0.012]);
    assert.equal(await evidence.committedCost({ runId: run._id }), before);
  });
});

describe('partial results and Claude location in a real run', () => {
  test('a 40106 answer with an overview is stored and counted as shown', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { run } = await queued({ includeClaude: true });
    const google = sender(() => ok(undefined, { status_code: 40106 })); const claude = sender(claudeOk);
    assert.equal(await processClaimedRun(run, deps({ google, claude })), 'completed');
    const docs = await docsOf(run._id);
    assert.ok(docs.every((d) => d.status === 'succeeded' && d.aiOverview.present && d.diagnostics.providerCode === 40106));
    assert.equal(google.bodies.length, 5);
    for (const b of claude.bodies) {
      assert.equal(b.web_search_country_iso_code, 'IN');
      assert.equal(b.web_search_city, /nashik/i.test(b.user_prompt) ? 'Nashik' : undefined, b.user_prompt);
    }
    assert.ok(claude.bodies.some((b) => b.web_search_city === 'Nashik'));
    assert.ok(docs.every((d) => d.claude.costHeld === 0 && toEvidenceDto(d).claude.searchLocation.set === true));
    assert.equal((await GoogleAioRun.findById(run._id).lean()).metrics.aiOverview.count, 5);
  });
});

describe('runs saved before this change', () => {
  test('a stored five-question run without any of the new fields still opens, and its failed question can be retried', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const { projectId, run } = await queued({ includeClaude: true });
    const text = run.questionSnapshot[4].text;
    let fail = true;
    const google = sender((n, b) => (fail && b.keyword === text ? taskError(40101) : ok())); const claude = sender(claudeOk);
    await processClaimedRun(run, deps({ google, claude }));
    // Take the documents back to their old shape, written without mongoose defaults.
    await GoogleAioEvidence.collection.updateMany({ runId: run._id }, { $unset: { costHeld: '', 'claude.costHeld': '', 'claude.request.web_search_city': '', 'diagnostics.attemptLog': '' } });
    await GoogleAioEvidence.collection.updateMany({ runId: run._id, status: 'failed' }, { $set: { cost: null, costStatus: 'unknown' } });
    await GoogleAioRun.collection.updateOne({ _id: run._id }, { $unset: { 'market.targetCities': '' }, $set: { 'policy.maxRunCost': 0 } });

    const old = await runs.getRun({ projectId, runId: run._id });
    assert.equal(toDetailDto(old).questions.length, 5);
    assert.equal(toOverviewDto(old).questionsAnswered, 4);
    const list = await evidence.listEvidence({ projectId, runId: run._id });
    const dtos = list.map((e) => toEvidenceDto(e, { detail: true }));
    assert.deepEqual(dtos.map((d) => d.observation), ['ai_overview', 'ai_overview', 'ai_overview', 'ai_overview', 'request_failed']);
    assert.ok(dtos.slice(0, 4).every((d) => d.overview.text && d.claude.text));

    fail = false;
    assert.equal((await retryFailedQuestions({ projectId, runId: run._id }, { config: cfg(), emit: () => {}, kick: () => {} })).scheduled, true);
    const again = await runs.claimRun({ runId: run._id, workerId: 'B', config: cfg() });
    assert.equal(await processClaimedRun(again, deps({ google, claude, workerId: 'B' })), 'completed');
    assert.ok((await docsOf(run._id)).every((d) => d.status === 'succeeded'));
  });
});
