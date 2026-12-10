import '../../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import mongoose from 'mongoose';

import SeoProject from '../../../../app_user/model/SeoProject.js';
import SocialAIStrategy from '../../../model/SocialAIStrategy.js';
import SocialMonthPlan from '../../../model/SocialMonthPlan.js';
import SocialContentCalendar from '../../../model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../../model/SocialContentCalendarItem.js';
import { updateProfile } from '../../socialBusinessProfileService.js';
import { startGeneration as startStrategy, setProviderOverride as setStrategyProvider, resetProviderOverride as resetStrategyProvider } from '../../aiStrategy/socialAIStrategyService.js';
import { setCalendarProviderOverride, resetCalendarProviderOverride } from '../calendarPlanningContext.js';
import { validRawStrategy, mockProvider } from '../../../testSupport/aiStrategyFixtures.js';
import { getMonthPlanState, startMonthPlan, updateMonthPlanRow, approveMonthPlan, updateCalendarSettings } from './monthPlanService.js';

/**
 * Calendar v5 month plan on a REAL MongoDB with MOCKED AI replies.
 * DATABASE: always the throwaway `odito_test_calendar_v5` (forced with dbName, whatever MONGO_URI names). The test refuses to run on any
 * other database and drops it when done. It never connects to odito_dev.
 */

const TEST_DB = 'odito_test_calendar_v5';
const TODAY = '2027-01-10';
const NOW = new Date('2027-01-10T09:00:00Z');
let mongoAvailable = false;
const prevFlag = process.env.SOCIAL_AI_CALENDAR_V5;

before(async () => {
  process.env.SOCIAL_AI_CALENDAR_V5 = 'true';
  try {
    await mongoose.connect(process.env.MONGO_URI, { dbName: TEST_DB, serverSelectionTimeoutMS: 1500 });
    if (mongoose.connection.db.databaseName !== TEST_DB) throw new Error('refusing: not the throwaway database');
    mongoAvailable = true;
    await SocialMonthPlan.syncIndexes();
  } catch (error) {
    if (/refusing/.test(error.message)) throw error;
    mongoAvailable = false;
  }
});
after(async () => {
  process.env.SOCIAL_AI_CALENDAR_V5 = prevFlag;
  resetCalendarProviderOverride(); resetStrategyProvider();
  if (mongoAvailable) {
    assert.equal(mongoose.connection.db.databaseName, TEST_DB);
    await mongoose.connection.db.dropDatabase();
    await mongoose.connection.close();
  }
});

const TOPICS = [
  'What the 3 parts of a Google result mean', 'How to reply to a bad review', 'Photos that make a practice look open',
  'Choosing categories on your Business Profile', 'Why opening hours matter on Google', 'A day at our front desk',
  'Writing a page title people click', 'Questions parents ask before they call', 'Meet the hygienist who calms nervous kids',
  'Fixing a wrong address on Google Maps', 'What to bring to a first check-up', 'How we sterilise our instruments',
  'Tooth-friendly snacks for school boxes', 'Reading your dental bill',
];

/** A scripted month-plan provider: reads the slots and audiences from the schema it is handed. `topics` can be replaced per call. */
function monthPlanProvider({ topicsFor = () => TOPICS, available = true } = {}) {
  const calls = [];
  return {
    calls,
    isAvailable: () => available,
    async generateCalendarPlan({ system, user, schema }) {
      const props = schema.properties.rows.items.properties;
      const slots = props.slot.enum;
      const audience = props.audienceRef.enum ? props.audienceRef.enum[0] : 'Families';
      calls.push({ system, user, schema });
      const topics = topicsFor(calls.length);
      const parsed = { rows: slots.map((slot, i) => ({ slot, funnel: ['tofu', 'mofu', 'bofu'][i % 3], topic: topics[i % topics.length], objective: 'engagement', primaryKpi: 'saves', hookIdea: 'Open with the question parents ask', audienceRef: audience, offerRef: null })) };
      return { parsed, usage: { inputTokens: 1000, outputTokens: 800 }, model: 'mock-month-plan', durationMs: 5, attempts: 1 };
    },
  };
}

const REQ = { startDate: '2027-02-01', postsPerWeek: 3, platforms: ['instagram'], timezone: 'Asia/Kolkata' };
const ok = (r) => { assert.equal(r.success, true, JSON.stringify(r.error)); return r; };

describe('calendar v5 month plan (real MongoDB odito_test_calendar_v5, mocked AI)', () => {
  let userId; let pid;

  beforeEach(async () => {
    if (!mongoAvailable) return;
    userId = new mongoose.Types.ObjectId();
    const project = await SeoProject.create({ user_id: userId, project_name: `V5 ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`, main_url: 'https://example.com', seo_scope: 'local', keywords: ['k'], description: 'Family dental practice', industry: 'Dentist' });
    pid = project._id.toString();
    await updateProfile(pid, userId, { audience: { primary: 'Young families' }, goals: ['More bookings'], toneOfVoice: { primary: 'Warm' } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('network is not available in this test'); };
    try {
      setStrategyProvider(mockProvider({ behavior: () => validRawStrategy() }));
      const r = await startStrategy(pid, userId, { background: false });
      assert.equal(r.generation.status, 'ready', JSON.stringify(r));
    } finally {
      resetStrategyProvider();
      globalThis.fetch = realFetch;
    }
  });

  test('flag off: nothing is enabled and nothing is written', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    process.env.SOCIAL_AI_CALENDAR_V5 = 'false';
    try {
      assert.deepEqual((await getMonthPlanState(pid)).state, { enabled: false });
      assert.equal((await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW })).error.code, 'FEATURE_DISABLED');
      assert.equal(await SocialMonthPlan.countDocuments({ project_id: pid }), 0);
    } finally { process.env.SOCIAL_AI_CALENDAR_V5 = 'true'; }
  });

  test('a February plan: 12 rows, slots decided in code, one AI call, review state', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const provider = monthPlanProvider();
    setCalendarProviderOverride(provider);
    const r = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.equal(r.plan.status, 'review', JSON.stringify(r.plan.generation));
    assert.equal(provider.calls.length, 1);
    assert.equal(r.plan.rows.length, 12);
    assert.deepEqual(r.plan.summary.formatCounts, { static_post: 6, carousel: 6 });
    assert.equal(r.plan.summary.adjacentSameFormat, 0);
    assert.ok(r.plan.rows.every((row) => row.postTime && row.timeBasis === 'starting_estimate' && row.pillar && row.topic && row.personaId === null));
    assert.equal(r.plan.request.timezone, 'Asia/Kolkata');
    assert.equal(r.plan.postDetailsAvailable, true);
    // the prompt carries the code-made slots as data
    assert.match(provider.calls[0].user, /format: Static/);
    // no v4 calendar was touched
    assert.equal(await SocialContentCalendar.countDocuments({ project_id: pid }), 0);
  });

  test('similar topics get ONE repair; still similar after it -> kept and flagged for the user', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const dup = [...TOPICS.slice(0, 11), 'What the three parts of a Google result mean'];
    const provider = monthPlanProvider({ topicsFor: () => dup });
    setCalendarProviderOverride(provider);
    const r = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.equal(provider.calls.length, 2);
    assert.match(provider.calls[1].user, /too close to slot 0/);
    assert.equal(r.plan.status, 'review');
    assert.equal(r.plan.generation.repaired, true);
    assert.equal(r.plan.rows[11].similarTo[0].otherSlot, 0);
    assert.equal(r.plan.rows[0].similarTo[0].otherSlot, 11);
  });

  test('similar on the first answer, fixed by the repair -> no flags', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const dup = [...TOPICS.slice(0, 11), 'What the three parts of a Google result mean'];
    setCalendarProviderOverride(monthPlanProvider({ topicsFor: (n) => (n === 1 ? dup : TOPICS) }));
    const r = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.ok(r.plan.rows.every((row) => !row.similarTo.length));
  });

  test('last month\'s posts count: a topic repeated from a January v4 calendar is caught', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const strategy = await SocialAIStrategy.findOne({ project_id: pid, status: 'ready' }).lean();
    const cal = await SocialContentCalendar.collection.insertOne({ project_id: new mongoose.Types.ObjectId(pid), version: 1, status: 'ready' });
    await SocialContentCalendarItem.collection.insertOne({ project_id: new mongoose.Types.ObjectId(pid), calendar_id: cal.insertedId, strategyId: strategy._id, strategyVersion: 1, order: 0, contentDate: '2027-01-20', dayOfWeek: 'wednesday', platforms: ['instagram'], format: 'static_post', contentPillar: 'x', contentType: 'educational', objective: 'engagement', primaryKpi: 'saves', topic: 'How to reply to bad reviews', removedAt: null });
    const provider = monthPlanProvider();
    setCalendarProviderOverride(provider);
    const r = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.match(provider.calls[0].user, /How to reply to bad reviews/); // shown to the model as last month
    assert.equal(r.plan.summary.priorTopicCount, 1);
    assert.equal(r.plan.rows[1].similarTo[0].priorDate, '2027-01-20');
  });

  test('a bad answer twice -> failed with a safe message; the next start works', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    setCalendarProviderOverride(monthPlanProvider({ topicsFor: () => ['The best clinic in town, guaranteed'] }));
    const r = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.equal(r.plan.status, 'failed');
    assert.equal(r.plan.generation.error.code, 'AI_BAD_OUTPUT');
    assert.doesNotMatch(JSON.stringify(r.plan), /prompt|api[_-]?key/i);
    setCalendarProviderOverride(monthPlanProvider());
    assert.equal(ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false })).plan.status, 'review');
  });

  test('the user edits a row: checks run, similarity is recomputed, code-decided fields stay', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    setCalendarProviderOverride(monthPlanProvider());
    const { plan } = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    const before = plan.rows[3];
    assert.equal((await updateMonthPlanRow(pid, userId, plan.id, 3, { date: '2027-02-02' })).error.code, 'NOT_EDITABLE');
    assert.equal((await updateMonthPlanRow(pid, userId, plan.id, 3, { postTime: '7pm' })).error.code, 'INVALID_ROW');
    const edited = ok(await updateMonthPlanRow(pid, userId, plan.id, 3, { topic: 'What the three parts of a Google result mean', postTime: '19:30', objective: 'awareness' })).plan;
    const row = edited.rows[3];
    assert.equal(row.date, before.date);
    assert.equal(row.pillar, before.pillar);
    assert.equal(row.postTime, '19:30');
    assert.equal(row.timeBasis, 'user');
    assert.equal(row.primaryKpi, 'reach'); // follows the new objective
    assert.deepEqual(row.editedFields.sort(), ['objective', 'postTime', 'primaryKpi', 'topic'].sort());
    assert.equal(row.similarTo[0].otherSlot, 0);
    // a claim word in the user's own words is a warning, not a refusal
    const claimed = ok(await updateMonthPlanRow(pid, userId, plan.id, 4, { topic: 'The best way to set opening hours' })).plan;
    assert.match(claimed.rows[4].warnings.join(' '), /claim word/);
    // a format change updates the counts; a Reel is never accepted
    assert.equal((await updateMonthPlanRow(pid, userId, plan.id, 0, { format: 'reel' })).error.code, 'INVALID_ROW');
    const flip = plan.rows[0].format === 'carousel' ? 'static_post' : 'carousel';
    const fmt = ok(await updateMonthPlanRow(pid, userId, plan.id, 0, { format: flip })).plan;
    assert.equal(fmt.summary.formatCounts[flip], 7);
  });

  test('approve: once; then rows are locked. Other projects cannot touch the plan', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    setCalendarProviderOverride(monthPlanProvider());
    const { plan } = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    const otherProject = await SeoProject.create({ user_id: userId, project_name: `Other ${Date.now()}`, main_url: 'https://other.example', seo_scope: 'local', keywords: ['k'], description: 'x', industry: 'x' });
    assert.equal((await approveMonthPlan(String(otherProject._id), userId, plan.id)).error.code, 'NOT_FOUND');
    assert.equal((await updateMonthPlanRow(String(otherProject._id), userId, plan.id, 0, { topic: 'Hijack' })).error.code, 'NOT_FOUND');
    const approved = ok(await approveMonthPlan(pid, userId, plan.id)).plan;
    assert.equal(approved.status, 'approved');
    assert.ok(approved.approvedAt);
    assert.equal((await updateMonthPlanRow(pid, userId, plan.id, 0, { topic: 'Late change here' })).error.code, 'NOT_EDITABLE');
  });

  test('settings: timezone and caption languages are saved on the profile and prefill the request', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    assert.equal((await updateCalendarSettings(pid, userId, { timezone: 'Mars/Base' })).error.code, 'INVALID_TIMEZONE');
    assert.equal((await updateCalendarSettings(pid, userId, { captionLanguages: ['english'] })).error.code, 'INVALID_LANGUAGES');
    const s = ok(await updateCalendarSettings(pid, userId, { timezone: 'america/new_york', captionLanguages: ['en', 'mr'], complianceLimits: ['No before/after photos'] })).settings;
    assert.deepEqual(s, { timezone: 'America/New_York', captionLanguages: ['en', 'mr'], complianceLimits: ['No before/after photos'] });
    const provider = monthPlanProvider();
    setCalendarProviderOverride(provider);
    const { timezone: _t, ...noTz } = REQ;
    const r = ok(await startMonthPlan(pid, userId, noTz, { today: TODAY, now: NOW, background: false }));
    assert.equal(r.plan.request.timezone, 'America/New_York');
    assert.deepEqual(r.plan.profile.captionLanguages, ['en', 'mr']);
    assert.match(provider.calls[0].user, /No before\/after photos/);
  });

  test('one plan generating per project; a stale one is closed and does not block', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = monthPlanProvider();
    const orig = slow.generateCalendarPlan;
    slow.generateCalendarPlan = async (args) => { await gate; return orig(args); };
    setCalendarProviderOverride(slow);
    const first = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW }));
    assert.equal(first.plan.status, 'generating');
    const second = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW }));
    assert.equal(second.alreadyRunning, true);
    assert.equal(second.plan.id, first.plan.id);
    release();
    for (let i = 0; i < 100 && (await SocialMonthPlan.findById(first.plan.id).lean()).status === 'generating'; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await SocialMonthPlan.findById(first.plan.id).lean()).status, 'review');
    // stale: a plan left "generating" by a dead process
    await SocialMonthPlan.updateOne({ _id: first.plan.id }, { $set: { status: 'generating', 'generation.startedAt': new Date(NOW.getTime() - 60 * 60 * 1000) } });
    setCalendarProviderOverride(monthPlanProvider());
    const third = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.equal(third.alreadyRunning, false);
    const closed = await SocialMonthPlan.findById(first.plan.id).lean();
    assert.equal(closed.generation.error.code, 'GENERATION_INTERRUPTED'); // closed as interrupted...
    assert.equal(closed.status, 'superseded'); // ...then replaced by the new plan once that reached review
  });
});
