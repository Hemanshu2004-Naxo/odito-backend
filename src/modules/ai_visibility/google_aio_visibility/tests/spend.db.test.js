import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { SpendDay, SpendReservation } from '../models/AiVisibilitySpend.js';
import GoogleAioRun from '../models/GoogleAioRun.js';
import { reserveSpend, settleSpend, accountSpendToday, getSpendConfig, nextDay } from '../services/spendLimits.js';
import { settleFinishedRuns } from '../services/spendReconcile.js';
import { startManualRun, spendCapOf } from '../services/startRunService.js';
import AiVisibilityQuestionSet from '../../shared/questions/models/AiVisibilityQuestionSet.js';
import { generateQuestionSet } from '../../shared/questions/services/questionGenerationService.js';
import { getGoogleAioConfig } from '../config/googleAioConfig.js';
import { getClaudeConfig } from '../claude/claudeConfig.js';
import { makeProfile } from '../../shared/tests/fixtures.js';
import { connectTestDb, disconnectTestDb, dropTestCollections } from '../../shared/tests/testDb.js';

/** Daily limits: $1.00 per account and $25.00 for the system, also when runs start at the same moment. */
const COLLECTIONS = ['ai_visibility_spend_days', 'ai_visibility_spend_reservations', 'google_aio_visibility_runs', 'ai_visibility_question_sets'];
let up = false;
before(async () => { up = await connectTestDb(); if (up) await Promise.all([SpendDay, SpendReservation, GoogleAioRun].map((M) => M.syncIndexes())); });
after(async () => { if (up) await dropTestCollections(COLLECTIONS); await disconnectTestDb(); });
beforeEach(async () => { if (up) await dropTestCollections(COLLECTIONS); });
const oid = () => new mongoose.Types.ObjectId();
const skip = (t) => { if (!up) { t.skip('MongoDB not available'); return true; } return false; };
const config = getSpendConfig({});
const loadPlanId = async () => null;
const total = async (id) => Math.round(((await SpendDay.findById(id).lean())?.amount ?? 0) * 1e6) / 1e6;

test('the limits are on by default and cannot be switched off', () => {
  assert.deepEqual({ ...getSpendConfig({}) }, { accountPerDay: 1, systemPerDay: 25, systemAlert: 15 });
  assert.equal(getSpendConfig({ AI_VISIBILITY_ACCOUNT_DAILY_LIMIT: '0', AI_VISIBILITY_SYSTEM_DAILY_LIMIT: 'x' }).accountPerDay, 1);
});

describe('daily limits', () => {
  test('ten runs of one account at the same moment: only two fit in $1.00', async (t) => {
    if (skip(t)) return;
    const now = new Date();
    const userId = String(oid());
    const out = await Promise.all(Array.from({ length: 10 }, () => reserveSpend({ id: String(oid()), userId, amount: 0.4, now }, { config, loadPlanId })));
    assert.equal(out.filter((r) => r.ok).length, 2);
    const no = out.find((r) => !r.ok);
    assert.equal(no.code, 'ACCOUNT_DAILY_LIMIT');
    assert.equal(no.availableAt.getTime(), nextDay(now).getTime());
    assert.equal(await total(`user:${userId}:${now.toISOString().slice(0, 10)}`), 0.8);
    assert.equal(await total(`system:${now.toISOString().slice(0, 10)}`), 0.8, 'refused runs left nothing behind');
  });

  test('eighty accounts at the same moment never pass $25.00, and the alert is given once', async (t) => {
    if (skip(t)) return;
    const now = new Date();
    const out = await Promise.all(Array.from({ length: 80 }, () => reserveSpend({ id: String(oid()), userId: String(oid()), amount: 0.4, now }, { config, loadPlanId })));
    const ok = out.filter((r) => r.ok).length;
    const sum = await total(`system:${now.toISOString().slice(0, 10)}`);
    assert.ok(sum <= 25, `${sum}`);
    assert.ok(ok <= 62);
    assert.ok(ok >= 55, `most of the budget is usable (${ok})`);
    assert.equal(out.find((r) => !r.ok).code, 'SYSTEM_DAILY_LIMIT');
    assert.ok((await SpendDay.findById(`system:${now.toISOString().slice(0, 10)}`).lean()).alertedAt);
  });

  test('settling gives back what was not spent, once', async (t) => {
    if (skip(t)) return;
    const userId = String(oid());
    await reserveSpend({ id: 'a', userId, amount: 0.4 }, { config, loadPlanId });
    assert.equal(await settleSpend({ id: 'a', total: 0.09 }), true);
    assert.equal(await settleSpend({ id: 'a', total: 0.09 }), false);
    const left = await accountSpendToday({ userId }, { config, loadPlanId });
    assert.deepEqual([left.limit, left.used], [1, 0.09]);
  });

  test('a retry round is charged only for what it adds', async (t) => {
    if (skip(t)) return;
    const userId = String(oid());
    await reserveSpend({ id: 'run:r1', userId, amount: 0.31, base: 0.09 }, { config, loadPlanId });
    await settleSpend({ id: 'run:r1', total: 0.11 });
    assert.equal((await accountSpendToday({ userId }, { config, loadPlanId })).used, 0.02);
  });

  test('a new day starts empty; a plan can have its own number', async (t) => {
    if (skip(t)) return;
    const userId = String(oid());
    const today = new Date();
    await reserveSpend({ id: 'd1', userId, amount: 0.9, now: today }, { config, loadPlanId });
    assert.equal((await reserveSpend({ id: 'd2', userId, amount: 0.4, now: today }, { config, loadPlanId })).ok, false);
    assert.equal((await reserveSpend({ id: 'd3', userId, amount: 0.4, now: nextDay(today) }, { config, loadPlanId })).ok, true);
    const { PLANS } = await import('../../../../config/plans.js');
    PLANS.pro.aiVisibility = { maxSpendPerDay: 3 };
    try { assert.equal((await reserveSpend({ id: 'd4', userId, amount: 0.4, now: today }, { config, loadPlanId: async () => 'pro' })).ok, true); } finally { delete PLANS.pro.aiVisibility; }
  });

  test('money left reserved by a crash after the run ended is given back by the sweep', async (t) => {
    if (skip(t)) return;
    const userId = String(oid());
    const runId = oid();
    await GoogleAioRun.collection.insertOne({ _id: runId, status: 'completed', projectId: oid() });
    await reserveSpend({ id: String(runId), userId, amount: 0.4 }, { config, loadPlanId });
    assert.equal(await settleFinishedRuns({ now: new Date() }), 0, 'too fresh');
    assert.equal(await settleFinishedRuns({ now: new Date(Date.now() + 300_000) }), 1);
    assert.equal((await accountSpendToday({ userId }, { config, loadPlanId })).used, 0);
  });
});

describe('starting a run', () => {
  const nashik = { project: { verified_business: { placeId: 'p1', name: 'ASG Eye Hospital', city: 'Nashik', state: 'Maharashtra', countryCode: 'IN' }, target_city: 'Nashik', location_source: 'user_entered', location: 'Nashik, Maharashtra' } };
  const gcfg = getGoogleAioConfig({ GOOGLE_AIO_VISIBILITY_ENABLED: 'true' });
  async function start(userId, projectId = oid(), extra = {}) {
    const profile = { ...makeProfile(nashik), projectId: String(projectId) };
    const g = await generateQuestionSet(profile, { provider: { isAvailable: () => false } });
    if (!(await AiVisibilityQuestionSet.exists({ projectId }))) await AiVisibilityQuestionSet.create({ projectId, version: 1, status: 'approved', profileHash: g.profileHash, generatorVersion: g.generatorVersion, inputs: g.inputs, language: g.language, generatedBy: g.generatedBy, questions: g.questions });
    return startManualRun({ projectId, userId, includeClaude: true }, { config: gcfg, claudeConfig: getClaudeConfig({}), buildProfile: async () => profile, loadLocations: async () => [{ location_code: 1, location_name: 'Nashik,Maharashtra,India', country_iso_code: 'IN', location_type: 'City' }], emit: () => {}, kick: () => {}, ...extra });
  }

  test('the third run in flight is refused with the time it is possible again; no run is created', async (t) => {
    if (skip(t)) return;
    const userId = oid();
    assert.equal((await start(userId)).scheduled, true);
    assert.equal((await start(userId)).scheduled, true);
    const third = await start(userId);
    assert.deepEqual([third.scheduled, third.reason], [false, 'ACCOUNT_DAILY_LIMIT']);
    assert.ok(third.details.availableAt instanceof Date);
    assert.equal(await GoogleAioRun.countDocuments({ userId }), 2);
  });

  test('a refused second run of the same project gives its reservation back', async (t) => {
    if (skip(t)) return;
    const userId = oid();
    const projectId = oid();
    await start(userId, projectId);
    assert.equal((await start(userId, projectId)).reason, 'ACTIVE_RUN_EXISTS');
    assert.equal((await accountSpendToday({ userId }, { config, loadPlanId })).used, 0.4);
  });

  test('a Google-only run reserves less', () => {
    assert.equal(spendCapOf({ questions: 5, useClaude: false, config: gcfg }), 0.12);
    assert.equal(spendCapOf({ questions: 6, useClaude: true, config: gcfg }), 0.4);
  });
});
