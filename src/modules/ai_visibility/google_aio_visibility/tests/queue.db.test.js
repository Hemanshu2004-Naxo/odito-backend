import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import GoogleAioRun from '../models/GoogleAioRun.js';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';
import AiVisibilityQuestionSet from '../../shared/questions/models/AiVisibilityQuestionSet.js';
import { SpendDay, SpendReservation } from '../models/AiVisibilitySpend.js';
import * as runs from '../services/runService.js';
import { startManualRun } from '../services/startRunService.js';
import { retryFailedQuestions } from '../services/retryFailedService.js';
import { processRun, finalizeExhaustedRun } from '../workers/runWorker.js';
import { committedCost } from '../services/evidenceService.js';
import { getGoogleAioConfig } from '../config/googleAioConfig.js';
import { getClaudeConfig } from '../claude/claudeConfig.js';
import { createQueueClient } from '../provider/queueClient.js';
import { toEvidenceDto } from '../controllers/googleAioController.js';
import { generateQuestionSet } from '../../shared/questions/services/questionGenerationService.js';
import { makeProfile } from '../../shared/tests/fixtures.js';
import { connectTestDb, disconnectTestDb, dropTestCollections } from '../../shared/tests/testDb.js';
import { fakeQueue, PRICE } from './fakeQueue.js';

/** Google through the DataForSEO queue: the real worker and a real database against a scripted provider that counts every PAID post. */
const COLLECTIONS = ['google_aio_visibility_runs', 'google_aio_visibility_evidence', 'ai_visibility_question_sets', 'ai_visibility_spend_days', 'ai_visibility_spend_reservations'];
let up = false;
before(async () => {
  up = await connectTestDb();
  if (up) await Promise.all([GoogleAioRun, GoogleAioEvidence, AiVisibilityQuestionSet, SpendDay, SpendReservation].map((M) => M.syncIndexes()));
});
after(async () => { if (up) await dropTestCollections(COLLECTIONS); await disconnectTestDb(); });
beforeEach(async () => { if (up) await dropTestCollections(COLLECTIONS); });

const oid = () => new mongoose.Types.ObjectId();
const cfg = (o = {}) => getGoogleAioConfig({ GOOGLE_AIO_VISIBILITY_ENABLED: 'true', ...o });
const nashik = { project: { verified_business: { placeId: 'p1', name: 'ASG Eye Hospital', city: 'Nashik', state: 'Maharashtra', countryCode: 'IN' }, target_city: 'Nashik', location_source: 'user_entered', location: 'Nashik, Maharashtra' } };
const profileFor = (id) => ({ ...makeProfile(nashik), projectId: String(id) });
const LOCATIONS = [{ location_code: 1007740, location_name: 'Nashik,Maharashtra,India', country_iso_code: 'IN', location_type: 'City' }];
const claudeAnswer = () => ({ text: 'ASG Eye Hospital is an option.', markdown: 'ASG Eye Hospital is an option.', references: [], cost: 0.012, modelName: 'claude-haiku-5-5', request: { user_prompt: 'x' }, attempts: 1, attemptLog: [{ cost: 0.012 }] });

/** A project with an approved set and a clock the test controls; sleeping moves the clock instead of waiting. */
async function setup({ trigger = 'manual', includeClaude = false, queue = fakeQueue(), claude = async () => claudeAnswer(), config = cfg() } = {}) {
  const clock = { t: Date.now() };
  const now = () => new Date(clock.t);
  const projectId = oid();
  const g = await generateQuestionSet(profileFor(projectId), { provider: { isAvailable: () => false } });
  await AiVisibilityQuestionSet.create({ projectId, version: 1, status: 'approved', profileHash: g.profileHash, generatorVersion: g.generatorVersion, inputs: g.inputs, language: g.language, generatedBy: g.generatedBy, questions: g.questions });
  const userId = oid();
  const res = await startManualRun({ projectId, userId, includeClaude, trigger }, { config, claudeConfig: getClaudeConfig({}), buildProfile: async (id) => profileFor(id), loadLocations: async () => LOCATIONS, emit: () => {}, kick: () => {}, now });
  const runId = String(res.run._id);
  const deps = (workerId) => ({
    config, claudeConfig: getClaudeConfig({}), workerId, now, emit: () => {}, buildProfile: async (id) => profileFor(id), queueClient: queue.client,
    fetch: async () => { throw new Error('the live method must not be used'); }, fetchClaude: claude, sleep: async (ms) => { clock.t += ms; },
  });
  /** What the every-minute sweep does, until the run ends. */
  const drive = async (worker = 'A', max = 400) => {
    let last;
    for (let i = 0; i < max; i += 1) {
      last = await processRun({ runId, ...deps(worker) });
      if (!['parked', 'not_claimed'].includes(last)) return last;
      clock.t += 60_000;
    }
    return last;
  };
  return { projectId, userId, runId, clock, now, deps, drive, queue, config, docs: () => GoogleAioEvidence.find({ runId }).sort({ position: 1 }).lean(), run: () => GoogleAioRun.findById(runId).lean() };
}
const skip = (t) => { if (!up) { t.skip('MongoDB not available'); return true; } return false; };
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m || ''} ${a} != ${b}`);

describe('queued Google run', () => {
  test('a manual run posts all questions once at high priority and ends with the real price', async (t) => {
    if (skip(t)) return;
    const s = await setup({ queue: fakeQueue({ plan: () => ({ polls: 3 }) }) });
    assert.equal(await processRun({ runId: s.runId, ...s.deps('A') }), 'completed', 'held open, not parked');
    assert.equal(s.queue.calls.post, 1);
    assert.equal(s.queue.paid(), 5);
    assert.ok([...s.queue.tasks.values()].every((x) => x.priority === 2 && x.body.load_async_ai_overview === true));
    const docs = await s.docs();
    assert.ok(docs.every((e) => e.status === 'succeeded' && e.aiOverview.present && e.cost === PRICE[2] && e.costHeld === 0 && e.providerRequestId === e.task.id));
    near((await s.run()).totalCost.amount, 5 * PRICE[2]);
  });

  test('an automatic run uses the normal queue, is parked while it waits, and does not use up its attempts', async (t) => {
    if (skip(t)) return;
    const s = await setup({ trigger: 'automatic', queue: fakeQueue({ plan: () => ({ polls: 12 }) }) });
    assert.equal(await processRun({ runId: s.runId, ...s.deps('A') }), 'parked');
    const parked = await s.run();
    assert.deepEqual([parked.status, parked.progress.stage, parked.lockedBy, parked.attempts], ['running', 'waiting', null, 0]);
    const waiting = await s.docs();
    assert.ok(waiting.every((e) => e.status === 'waiting' && e.task.id));
    assert.equal(toEvidenceDto(waiting[0]).observation, 'waiting');
    assert.equal(await runs.countLiveRunning({ now: s.now() }), 0, 'a waiting run does not block other runs');
    assert.equal(await s.drive('B'), 'completed');
    assert.equal(s.queue.paid(), 5);
    assert.ok([...s.queue.tasks.values()].every((x) => x.priority === 1));
  });

  test('"no overview" from the normal queue is checked once at high priority', async (t) => {
    if (skip(t)) return;
    const seen = new Map();
    const queue = fakeQueue({ plan: (task, n) => {
      if (!seen.has(task.keyword)) seen.set(task.keyword, seen.size);
      const i = seen.get(task.keyword);
      if (i === 0) return { overview: n > 1, ...(n === 1 ? { cost: 0.0012 } : {}) }; // the recheck finds one
      if (i === 1) return { overview: false, ...(n === 1 ? { cost: 0.0012 } : {}) }; // really none
      if (i === 2) return n === 1 ? { overview: false, cost: 0.0012 } : { code: 40102 }; // the recheck fails
      return {};
    } });
    const s = await setup({ trigger: 'automatic', queue });
    assert.equal(await s.drive(), 'completed');
    assert.equal(queue.paid(), 8, 'three rechecks, never a second one');
    const by = Object.fromEntries((await s.docs()).map((e) => [seen.get(e.questionText), e]));
    assert.equal(by[0].aiOverview.present, true);
    near(by[0].cost, 0.0012 + PRICE[2]);
    assert.equal(by[1].aiOverview.present, false);
    assert.equal(by[1].status, 'succeeded');
    assert.equal(by[2].aiOverview.present, false, 'the first valid answer stands when the recheck fails');
    assert.ok(Object.values(by).every((e) => Math.abs(e.costHeld) < 1e-9));
    near(await committedCost({ runId: s.runId }), queue.billed());
  });

  test('a user-started "no overview" is final: it already ran at high priority', async (t) => {
    if (skip(t)) return;
    const s = await setup({ queue: fakeQueue({ plan: () => ({ overview: false }) }) });
    assert.equal(await s.drive(), 'completed');
    assert.equal(s.queue.paid(), 5);
  });

  test('a provider failure is posted again a minute later, at most twice, then fails; 40106 without an overview only once', async (t) => {
    if (skip(t)) return;
    const seen = [];
    const queue = fakeQueue({ plan: (task, n) => {
      if (!seen.includes(task.keyword)) seen.push(task.keyword);
      const i = seen.indexOf(task.keyword);
      if (i === 0) return n < 3 ? { code: 40101 } : {};
      if (i === 1) return { code: 40101 };
      if (i === 2) return { code: 40106, overview: false };
      if (i === 3) return { code: 40106 };
      return {};
    } });
    const s = await setup({ queue });
    assert.equal(await s.drive(), 'partial');
    const by = Object.fromEntries((await s.docs()).map((e) => [seen.indexOf(e.questionText), e]));
    assert.equal(by[0].status, 'succeeded');
    assert.deepEqual([by[1].status, by[1].errorCode, by[1].cost], ['failed', 'GOOGLE_AIO_SEARCH_ENGINE_ERROR', 0]);
    assert.deepEqual([by[2].status, by[2].errorCode], ['failed', 'GOOGLE_AIO_PARTIAL_RESULTS'], 'never "no overview"');
    near(by[2].cost, 2 * PRICE[2]);
    assert.equal(by[3].aiOverview.present, true);
    assert.equal(queue.paid(), 3 + 3 + 2 + 1 + 1);
    near(await committedCost({ runId: s.runId }), queue.billed());
  });
});

describe('never paying twice', () => {
  test('the answer to the post is lost: the tasks are found by their tag', async (t) => {
    if (skip(t)) return;
    const s = await setup({ queue: fakeQueue({ onPost: (b, n) => (n === 1 ? 'lost' : null) }) });
    assert.equal(await s.drive(), 'completed');
    assert.equal(s.queue.paid(), 5);
    assert.ok(s.queue.calls.find >= 1);
  });

  test('the process dies while posting: the next worker collects the same tasks', async (t) => {
    if (skip(t)) return;
    const s = await setup({ queue: fakeQueue({ onPost: (b, n) => (n === 1 ? 'hang' : null) }) });
    processRun({ runId: s.runId, ...s.deps('dead') }); // never returns
    while (s.queue.calls.post === 0) await new Promise((r) => { setTimeout(r, 10); }); // eslint-disable-line no-await-in-loop
    assert.ok((await s.docs()).every((e) => e.status === 'running' && e.task.tag && !e.task.id && e.costHeld > 0), 'the tag and the money were saved before the post');
    s.clock.t += 10 * 60_000; // the lease is over
    assert.equal(await s.drive('B'), 'completed');
    assert.equal(s.queue.paid(), 5);
    near(await committedCost({ runId: s.runId }), s.queue.billed());
  });

  test('the process dies before the post reached DataForSEO: posted once, by the next worker', async (t) => {
    if (skip(t)) return;
    const s = await setup();
    const dead = { ...s.queue.client, postTasks: () => new Promise(() => {}) };
    processRun({ runId: s.runId, ...s.deps('dead'), queueClient: dead });
    while (!(await s.docs()).some((e) => e.task?.tag)) await new Promise((r) => { setTimeout(r, 10); }); // eslint-disable-line no-await-in-loop
    s.clock.t += 10 * 60_000;
    assert.equal(await s.drive('B'), 'completed');
    assert.equal(s.queue.paid(), 5);
    assert.ok((await s.docs()).every((e) => Math.abs(e.costHeld) < 1e-9));
  });

  test('a restart while waiting only collects', async (t) => {
    if (skip(t)) return;
    const s = await setup({ trigger: 'automatic', queue: fakeQueue({ plan: () => ({ polls: 5 }) }) });
    for (const w of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) { await processRun({ runId: s.runId, ...s.deps(w) }); s.clock.t += 60_000; } // eslint-disable-line no-await-in-loop
    assert.equal((await s.run()).status, 'completed');
    assert.equal(s.queue.paid(), 5);
  });

  test('two workers at once: one run, five tasks', async (t) => {
    if (skip(t)) return;
    const s = await setup();
    const out = await Promise.all(['A', 'B', 'C'].map((w) => processRun({ runId: s.runId, ...s.deps(w) })));
    assert.deepEqual(out.sort(), ['completed', 'not_claimed', 'not_claimed']);
    assert.equal(s.queue.paid(), 5);
  });

  test('a task that takes too long fails, and Retry collects that same task for free', async (t) => {
    if (skip(t)) return;
    let ready = false;
    const queue = fakeQueue({ plan: () => ({ polls: 1e9 }) });
    const s = await setup({ queue });
    assert.equal(await s.drive(), 'failed');
    const failed = await s.docs();
    assert.ok(failed.every((e) => e.errorCode === 'GOOGLE_AIO_TASK_TIMEOUT' && e.retryable));
    near(await committedCost({ runId: s.runId }), 5 * PRICE[2], 'posted tasks count');
    ready = true;
    for (const x of queue.tasks.values()) x.end.polls = ready ? 0 : 1e9;
    const r = await retryFailedQuestions({ projectId: s.projectId, runId: s.runId, now: s.now }, { config: s.config, emit: () => {}, kick: () => {} });
    assert.equal(r.scheduled, true);
    assert.equal(await s.drive('B'), 'completed');
    assert.equal(queue.paid(), 5, 'nothing was bought again');
    near(await committedCost({ runId: s.runId }), queue.billed());
  });

  test('a run whose claims are used up keeps its waiting tasks collectable', async (t) => {
    if (skip(t)) return;
    const s = await setup({ trigger: 'automatic', queue: fakeQueue({ plan: () => ({ polls: 1e9 }) }) });
    await processRun({ runId: s.runId, ...s.deps('A') });
    await GoogleAioRun.updateOne({ _id: s.runId }, { $set: { attempts: 3, 'lease.expiresAt': new Date(0) } });
    await finalizeExhaustedRun(await s.run(), { config: s.config, now: s.now });
    assert.ok((await s.docs()).every((e) => e.status === 'failed' && e.errorCode === 'GOOGLE_AIO_TASK_TIMEOUT' && e.task.id && e.costHeld === 0));
  });
});

describe('DataForSEO is down', () => {
  test('the run waits as "delayed", fails nothing, and finishes when the service is back', async (t) => {
    if (skip(t)) return;
    let down = true;
    let claudeCalls = 0;
    const s = await setup({ includeClaude: true, queue: fakeQueue({ down: () => down }), claude: async () => { claudeCalls += 1; return claudeAnswer(); } });
    assert.equal(await processRun({ runId: s.runId, ...s.deps('A') }), 'parked');
    const waiting = await s.run();
    assert.equal(waiting.progress.stage, 'delayed');
    assert.equal(waiting.outage.count, 1);
    assert.equal(claudeCalls, 0, 'Claude uses the same service');
    s.clock.t += 60_000; await processRun({ runId: s.runId, ...s.deps('A') });
    assert.equal(s.queue.paid(), 0);
    down = false;
    assert.equal(await s.drive(), 'completed');
    assert.deepEqual([s.queue.paid(), claudeCalls], [5, 5]);
    assert.equal(await committedCost({ runId: s.runId }) > 0, true);
  });

  test('after a day of trying, the questions fail and can be retried', async (t) => {
    if (skip(t)) return;
    const s = await setup({ trigger: 'automatic', queue: fakeQueue({ down: () => true }) });
    assert.equal(await s.drive('A', 2000), 'failed');
    assert.ok((await s.docs()).every((e) => e.status === 'failed' && e.retryable));
    near(await committedCost({ runId: s.runId }), 0, 'nothing was sent');
  });
});

describe('Claude next to a waiting Google', () => {
  test('Claude is asked once while Google is still working', async (t) => {
    if (skip(t)) return;
    let calls = 0;
    const s = await setup({ trigger: 'automatic', includeClaude: true, queue: fakeQueue({ plan: () => ({ polls: 10 }) }), claude: async () => { calls += 1; return claudeAnswer(); } });
    await processRun({ runId: s.runId, ...s.deps('A') });
    const docs = await s.docs();
    assert.ok(docs.every((e) => e.status === 'waiting' && e.claude.status === 'succeeded'));
    assert.equal(await s.drive('B'), 'completed');
    assert.equal(calls, 5);
  });

  test('cancel: paid tasks keep their price, nothing more is sent', async (t) => {
    if (skip(t)) return;
    const s = await setup({ trigger: 'automatic', queue: fakeQueue({ plan: () => ({ polls: 1e9 }) }) });
    await processRun({ runId: s.runId, ...s.deps('A') });
    await runs.requestCancel({ projectId: s.projectId, runId: s.runId });
    assert.equal(await s.drive(), 'cancelled');
    assert.ok((await s.docs()).every((e) => e.status === 'cancelled' && e.cost === PRICE[1]));
    assert.equal(s.queue.paid(), 5);
  });

  test('a recheck needs its own room under the cap; without it the first, valid answer stands', async (t) => {
    if (skip(t)) return;
    const s = await setup({ trigger: 'automatic', queue: fakeQueue({ plan: () => ({ overview: false, cost: 0.0012 }) }), config: cfg({ GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: '0.032' }) });
    await s.drive();
    const docs = await s.docs();
    assert.ok(s.queue.billed() <= 0.032, `$${s.queue.billed()}`);
    assert.ok(docs.filter((e) => e.status === 'succeeded').every((e) => e.aiOverview.present === false));
    assert.ok(s.queue.paid() >= 5 && docs.every((e) => (e.task?.posts ?? 0) <= 2));
  });

  test('the cost cap also holds for the queue', async (t) => {
    if (skip(t)) return;
    const s = await setup({ config: cfg({ GOOGLE_AIO_VISIBILITY_MAX_RUN_COST: '0.012' }) });
    assert.equal(await s.drive(), 'partial');
    assert.ok(s.queue.billed() <= 0.012 && s.queue.paid() === 2, `${s.queue.paid()} tasks, $${s.queue.billed()}`);
    assert.ok((await s.docs()).some((e) => e.errorCode === 'COST_LIMIT_REACHED'));
  });
});

test('a test without a scripted provider is refused, never billed', async () => {
  await assert.rejects(createQueueClient().postTasks([{}]), /refused in tests/);
});
