import '../../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import mongoose from 'mongoose';

import SeoProject from '../../../../app_user/model/SeoProject.js';
import SocialMonthPlan from '../../../model/SocialMonthPlan.js';
import SocialContentCalendar from '../../../model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../../model/SocialContentCalendarItem.js';
import { updateProfile } from '../../socialBusinessProfileService.js';
import { startGeneration as startStrategy, setProviderOverride as setStrategyProvider, resetProviderOverride as resetStrategyProvider } from '../../aiStrategy/socialAIStrategyService.js';
import { setCalendarProviderOverride, resetCalendarProviderOverride } from '../calendarPlanningContext.js';
import { getCalendarState, resumeCalendar } from '../socialContentCalendarService.js';
import { approvePost, updateItem } from '../socialContentCalendarItemService.js';
import { validRawStrategy, mockProvider } from '../../../testSupport/aiStrategyFixtures.js';
import { getMonthPlanState, startMonthPlan, approveMonthPlan } from './monthPlanService.js';
import { startWritingPosts, regenerateV5Post } from './postDetailService.js';

/**
 * Calendar v5 stage C (write the posts, regenerate one) on a REAL MongoDB with MOCKED AI replies.
 * DATABASE: always the throwaway `odito_test_calendar_v5c` (forced with dbName). The test refuses any other database and drops it when
 * done. It has its own name so it never races monthPlan.live.test.js (which drops `odito_test_calendar_v5`) when files run in parallel.
 */

const TEST_DB = 'odito_test_calendar_v5c';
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
    await Promise.all([SocialMonthPlan.syncIndexes(), SocialContentCalendar.syncIndexes(), SocialContentCalendarItem.syncIndexes()]);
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
  'What to bring to a first check-up', 'How to reply to a bad review', 'Photos that make a practice look open',
  'Choosing a toothbrush for a toddler', 'Why we ask about medicines', 'A day at our front desk',
  'Questions parents ask before they call', 'Meet the hygienist who calms nervous kids', 'Tooth-friendly snacks for school boxes',
  'How we sterilise our instruments', 'Reading your dental bill', 'When to bring a child for a first visit', 'Brushing with braces', 'Flossing made simple',
];

/** Stage B: a scripted month plan (reads the slots from the schema). */
const monthPlanProvider = () => ({
  isAvailable: () => true,
  async generateCalendarPlan({ schema }) {
    const props = schema.properties.rows.items.properties;
    const audience = props.audienceRef.enum ? props.audienceRef.enum[0] : 'Families';
    const parsed = { rows: props.slot.enum.map((slot, i) => ({ slot, funnel: ['tofu', 'mofu', 'bofu'][i % 3], topic: TOPICS[i], objective: 'engagement', primaryKpi: 'saves', hookIdea: 'Open with the question parents ask', audienceRef: audience, offerRef: null })) };
    return { parsed, usage: { inputTokens: 1000, outputTokens: 800 }, model: 'mock-month-plan', attempts: 1 };
  },
});

const topicOf = (user) => (user.match(/\ntopic: (.+)\n/) || [])[1];

/**
 * Stage C: a scripted post writer. It answers by the format in the schema it is handed and the topic in the prompt.
 * `bad(topic, nthCallForTopic)` -> true returns an answer Odito must refuse (9 unique hashtags).
 */
function postProvider({ bad = () => false } = {}) {
  const calls = [];
  const perTopic = new Map();
  return {
    calls,
    isAvailable: () => true,
    async generateCalendarPlan({ system, user, schema, toolName }) {
      const topic = topicOf(user);
      const n = (perTopic.get(topic) || 0) + 1;
      perTopic.set(topic, n);
      calls.push({ system, user, schema, toolName, topic });
      const carousel = !!schema.properties.cover;
      const both = !!schema.properties.platformContent;
      const v = /current_version/.test(user) ? 'Fresh' : 'First';
      const parsed = {
        hook: `${v} look: ${topic}?`.slice(0, 140),
        angle: 'A calm, practical view for parents.',
        contentBrief: `What parents should know about: ${topic}`.slice(0, 300),
        caption: `${v} look: ${topic}?\n\nHere is what helps, in plain words.\n\nSave this for later.`,
        hashtags: bad(topic, n) ? Array.from({ length: 9 }, (_, i) => `#Tag${i}`) : ['#Nashik', '#nashik', '#DentalCare', '#FamilyDentist'],
        seoKeywords: ['family dentist', 'dental tips', 'kids teeth'],
        engagement: { type: 'question', text: 'What would you add?' },
        facebookNotes: both ? 'Facebook can add one more example.' : '',
        scene: { object: 'a small paper checklist', action: `a hand ticks one box: ${topic}`.slice(0, 100), setting: 'on a clinic reception desk' }, // a real scene shows its own post's point (the unrelated-scene check)
        pictureStyle: 'photo',
        requiresReview: false,
        approvalNotes: '',
        footerDisclaimer: '',
        ...(carousel
          ? { cover: { headline: `${v}: ${topic}`.slice(0, 70), kicker: null }, slides: ['Start with one small step', 'Ask us anything at the desk', 'Bring the questions you have'], lastSlide: { cta: 'Book a check-up', saveShareLine: 'Save it for your next visit' } }
          : { headline: `${v}: ${topic}`.slice(0, 70), subline: 'Simple steps for busy parents', primaryCta: 'Book a check-up' }),
        ...(both ? { platformContent: [
          { platform: 'facebook', caption: `${v} look for Facebook.`, primaryCta: 'Book a check-up', hashtags: ['#Nashik'] },
          { platform: 'instagram', caption: `${v} look for Instagram.`, primaryCta: 'Book a check-up', hashtags: ['#Nashik'] },
        ] } : {}),
      };
      return { parsed, usage: { inputTokens: 600, outputTokens: 400 }, model: 'mock-post-writer', attempts: 1 };
    },
  };
}

const REQ = { startDate: '2027-02-01', postsPerWeek: 3, platforms: ['instagram'], timezone: 'Asia/Kolkata' };
const ok = (r) => { assert.equal(r.success, true, JSON.stringify(r.error)); return r; };

describe('calendar v5 stage C (real MongoDB odito_test_calendar_v5c, mocked AI)', () => {
  let userId; let pid; let planId;

  beforeEach(async () => {
    if (!mongoAvailable) return;
    userId = new mongoose.Types.ObjectId();
    const project = await SeoProject.create({ user_id: userId, project_name: `V5C ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`, main_url: 'https://example.com', seo_scope: 'local', keywords: ['k'], description: 'Family dental practice', industry: 'Dentist' });
    pid = project._id.toString();
    await updateProfile(pid, userId, { audience: { primary: 'Young families' }, goals: ['More bookings'], toneOfVoice: { primary: 'Warm' } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('network is not available in this test'); };
    try {
      setStrategyProvider(mockProvider({ behavior: () => validRawStrategy() }));
      assert.equal((await startStrategy(pid, userId, { background: false })).generation.status, 'ready');
    } finally {
      resetStrategyProvider();
      globalThis.fetch = realFetch;
    }
    setCalendarProviderOverride(monthPlanProvider());
    const { plan } = ok(await startMonthPlan(pid, userId, REQ, { today: TODAY, now: NOW, background: false }));
    assert.equal(plan.status, 'review', JSON.stringify(plan.generation));
    planId = plan.id;
  });

  test('refused until the plan is approved; refused with the flag off', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    setCalendarProviderOverride(postProvider());
    assert.equal((await startWritingPosts(pid, userId, planId, { now: NOW, background: false })).error.code, 'PLAN_NOT_APPROVED');
    ok(await approveMonthPlan(pid, userId, planId));
    process.env.SOCIAL_AI_CALENDAR_V5 = 'false';
    try {
      assert.equal((await startWritingPosts(pid, userId, planId, { now: NOW, background: false })).error.code, 'FEATURE_DISABLED');
    } finally { process.env.SOCIAL_AI_CALENDAR_V5 = 'true'; }
    assert.equal(await SocialContentCalendar.countDocuments({ project_id: pid }), 0);
  });

  test('write the posts: one call per row, saved as the current calendar, per-format details, idempotent', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    ok(await approveMonthPlan(pid, userId, planId));
    const provider = postProvider();
    setCalendarProviderOverride(provider);
    const r = ok(await startWritingPosts(pid, userId, planId, { now: NOW, background: false }));
    assert.equal(r.posts.status, 'ready', JSON.stringify(r.posts));
    assert.equal(r.posts.writtenPosts, 12);
    assert.equal(provider.calls.length, 12);
    assert.ok(provider.calls.every((c) => c.toolName === 'emit_post_details'));

    const cal = await SocialContentCalendar.findById(r.posts.calendarId).lean();
    assert.equal(cal.engine, 'v5');
    assert.equal(String(cal.monthPlanId), planId);
    assert.equal(cal.generation.usage.inputTokens, 12 * 600);
    const plan = await SocialMonthPlan.findById(planId).lean();
    const items = await SocialContentCalendarItem.find({ calendar_id: cal._id }).sort({ slot: 1 }).lean();
    assert.equal(items.length, 12);
    for (const it of items) {
      const row = plan.rows.find((x) => x.slot === it.slot);
      assert.equal(it.contentDate, row.date);
      assert.equal(it.format, row.format);
      assert.equal(it.topic, row.topic);
      assert.ok(it.hashtags.length <= 5 && new Set(it.hashtags.map((h) => h.toLowerCase())).size === it.hashtags.length);
      assert.match(it.creativeDirection, /^Scene: /);
      assert.ok(it.onCreativeText && it.postDetails.headline === it.onCreativeText);
      assert.equal(it.postDetails.postTime, row.postTime);
      if (it.format === 'carousel') { assert.equal(it.slideTexts.length, 3); assert.equal(it.postDetails.lastSlide.cta, 'Book a check-up'); } else { assert.deepEqual(it.slideTexts, []); assert.equal(it.postDetails.subline, 'Simple steps for busy parents'); }
    }
    // the calendar page shows it as the current calendar, with the v5 details
    const state = await getCalendarState(pid, { now: NOW });
    assert.equal(state.calendar.engine, 'v5');
    assert.equal(state.items.length, 12);
    assert.ok(state.items[0].postDetails?.scene?.object);
    assert.equal((await getMonthPlanState(pid, { now: NOW })).state.posts.status, 'ready');
    // a second click returns the same calendar and makes no call
    const again = ok(await startWritingPosts(pid, userId, planId, { now: NOW, background: false }));
    assert.equal(again.alreadyStarted, true);
    assert.equal(provider.calls.length, 12);
  });

  test('a refused answer gets one repair; refused twice -> partial, and resume writes only the missing posts', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    ok(await approveMonthPlan(pid, userId, planId));
    const plan = await SocialMonthPlan.findById(planId).lean();
    const repaired = plan.rows[1].topic;
    const broken = plan.rows[6].topic;
    let healed = false;
    const provider = postProvider({ bad: (topic, n) => (topic === repaired && n === 1) || (topic === broken && !healed) });
    setCalendarProviderOverride(provider);
    const r = ok(await startWritingPosts(pid, userId, planId, { now: NOW, background: false }));
    assert.equal(r.posts.status, 'partial');
    assert.equal(r.posts.failure.code, 'AI_BAD_OUTPUT');
    const saved = await SocialContentCalendarItem.find({ calendar_id: r.posts.calendarId }).select('slot topic').lean();
    assert.ok(saved.some((s) => s.topic === repaired), 'the repaired post was saved');
    assert.ok(!saved.some((s) => s.topic === broken), 'the refused post was not saved');
    assert.ok(provider.calls.filter((c) => c.topic === repaired).length === 2);
    assert.match(provider.calls.filter((c) => c.topic === repaired)[1].user, /previous_attempt_feedback/);

    healed = true;
    const before = provider.calls.length;
    const missing = 12 - saved.length;
    const resumed = ok(await resumeCalendar(pid, { now: NOW, background: false, userId }));
    assert.equal(resumed.generation.status, 'ready');
    assert.equal(provider.calls.length - before, missing, 'only the missing posts were written');
    assert.equal(await SocialContentCalendarItem.countDocuments({ calendar_id: r.posts.calendarId }), 12);
  });

  test('regenerate ONE post: only that post changes; other posts, revisions and approvals stay; approved and edited posts are protected', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    ok(await approveMonthPlan(pid, userId, planId));
    const provider = postProvider();
    setCalendarProviderOverride(provider);
    const { posts } = ok(await startWritingPosts(pid, userId, planId, { now: NOW, background: false }));
    let items = await SocialContentCalendarItem.find({ calendar_id: posts.calendarId }).sort({ slot: 1 }).lean();

    // approve post 0 with the existing approval flow (v5 items are ordinary calendar items)
    const approved = ok(await approvePost(pid, userId, String(items[0]._id), { expectedRevision: items[0].revision }, { today: TODAY }));
    assert.ok(approved.item.approvalId);
    items = await SocialContentCalendarItem.find({ calendar_id: posts.calendarId }).sort({ slot: 1 }).lean();
    const snapshot = new Map(items.map((i) => [String(i._id), { revision: i.revision, approvalId: String(i.approvalId || ''), caption: i.caption, updatedAt: i.updatedAt.getTime() }]));

    const target = items[3];
    const calls = provider.calls.length;
    const r = ok(await regenerateV5Post(pid, userId, String(target._id), { expectedRevision: target.revision }));
    assert.equal(provider.calls.length - calls, 1, 'one call');
    assert.match(provider.calls.at(-1).user, /current_version/);
    assert.equal(r.item.revision, target.revision + 1);
    assert.match(r.item.caption, /^Fresh look/);
    assert.equal(r.item.topic, target.topic);
    assert.equal(r.item.date, target.contentDate);

    const after = await SocialContentCalendarItem.find({ calendar_id: posts.calendarId }).lean();
    for (const it of after) {
      if (String(it._id) === String(target._id)) continue;
      const was = snapshot.get(String(it._id));
      assert.deepEqual({ revision: it.revision, approvalId: String(it.approvalId || ''), caption: it.caption, updatedAt: it.updatedAt.getTime() }, was, `item ${it.slot} changed`);
    }

    // an approved post is never rewritten unseen
    assert.equal((await regenerateV5Post(pid, userId, String(items[0]._id), { expectedRevision: snapshot.get(String(items[0]._id)).revision })).error.code, 'POST_APPROVED');
    // a stale revision is refused
    assert.equal((await regenerateV5Post(pid, userId, String(target._id), { expectedRevision: target.revision })).error.code, 'ITEM_CONFLICT');
    // the person's own caption is protected unless they confirm
    const other = after.find((i) => i.slot === 5);
    const edited = ok(await updateItem(pid, userId, String(other._id), { expectedRevision: other.revision, caption: 'My own words about this.' }, { today: TODAY }));
    const blocked = await regenerateV5Post(pid, userId, String(other._id), { expectedRevision: edited.item.revision });
    assert.equal(blocked.error.code, 'EDITED_FIELDS');
    assert.deepEqual(blocked.error.editedFields, ['caption']);
    const forced = ok(await regenerateV5Post(pid, userId, String(other._id), { expectedRevision: edited.item.revision, overwriteEdited: true }));
    assert.match(forced.item.caption, /^Fresh look/);
    assert.ok(!forced.item.editedFields.includes('caption'));
  });

  test('a v4 calendar is never rewritten by the v5 path', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    ok(await approveMonthPlan(pid, userId, planId));
    setCalendarProviderOverride(postProvider());
    const { posts } = ok(await startWritingPosts(pid, userId, planId, { now: NOW, background: false }));
    // turn this calendar into a v4 one (as an old calendar is): the v5 rewrite refuses it
    await SocialContentCalendar.updateOne({ _id: posts.calendarId }, { $unset: { engine: 1, monthPlanId: 1 } });
    const it = await SocialContentCalendarItem.findOne({ calendar_id: posts.calendarId }).lean();
    assert.equal((await regenerateV5Post(pid, userId, String(it._id), { expectedRevision: it.revision })).error.code, 'NOT_V5');
  });
});
