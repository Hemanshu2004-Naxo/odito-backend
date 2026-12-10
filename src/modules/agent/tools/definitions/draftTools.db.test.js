import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import ReviewReplyDraft from '../../model/ReviewReplyDraft.js';
import { createDraftTools } from './draftTools.js';
import { createToolRegistry } from '../registry.js';
import { forbiddenFieldsCheck, createSchemaCheck, createRunCapCheck } from '../validation.js';
import { wrapSiteText } from '../siteText.js';

// draft_review_reply with its DEFAULT readers and draft store, against a throwaway local MongoDB (random name, dropped
// at the end). Proves: a draft is stored, re-drafting replaces the single open draft, the review itself is untouched.
dotenv.config();
const DB_NAME = `odito_agentdraft_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
let GoogleConnection; let Review;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    ({ default: GoogleConnection } = await import('../../../app_user/model/GoogleConnection.js'));
    ({ default: Review } = await import('../../../app_user/model/BusinessProfileReview.js'));
    await Promise.all([ReviewReplyDraft.init(), GoogleConnection.init(), Review.init()]);
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {})));
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await mongoose.disconnect().catch(() => {});
});

const P = new mongoose.Types.ObjectId();
const U = new mongoose.Types.ObjectId();
const RUN = new mongoose.Types.ObjectId().toString();
const ctx = Object.freeze({
  projectId: String(P), userId: String(U), runId: RUN,
  project: Object.freeze({ id: String(P), mainUrl: 'https://shop.example', industry: null }),
  plan: Object.freeze({ id: null }),
  connections: Object.freeze({
    wordpress: Object.freeze({ connected: false, bridgeInstalled: false, bridgeVersion: null }),
    searchConsole: Object.freeze({ connected: false, siteUrl: null }),
    businessProfile: Object.freeze({ connected: true }),
  }),
});
const reg = () => createToolRegistry({
  tools: createDraftTools(),
  policyStore: { getPolicies: async () => new Map() },
  inputChecks: [createRunCapCheck({ counters: { callsInRun: async () => 0 } }), forbiddenFieldsCheck, createSchemaCheck()],
  finish: (c, def, r) => wrapSiteText(r, def.siteTextFields),
});
const REASON = 'The reviewer praised the staff; this thanks them by name.';
const review = (o) => ({
  project_id: P, business_account_id: 'accounts/1', business_location_id: 'locations/1', google_resource_name: 'x', star_rating: 5,
  comment: 'Lovely staff', review_create_time: new Date('2026-11-01'), review_update_time: new Date('2026-11-01'), last_seen_at: new Date(), is_deleted: false, ...o,
});

test('stores a draft, re-drafting replaces the open draft; the review document is not changed', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  await GoogleConnection.collection.insertOne({ user_id: U, project_id: P, purpose: 'business_profile', status: 'active', business_location_id: 'locations/1' });
  const { insertedId } = await Review.collection.insertOne(review({ google_review_id: 'g-1', reply: { comment: null } }));
  const reviewBefore = await Review.collection.findOne({ _id: insertedId });

  const first = await reg().runTool(ctx, 'draft_review_reply', { reviewId: String(insertedId), text: 'Thank you so much!', reason: REASON });
  assert.equal(first.code, 'OK', first.content);
  const a = JSON.parse(first.content);
  assert.equal(a.created, true);
  const second = JSON.parse((await reg().runTool(ctx, 'draft_review_reply', { reviewId: String(insertedId), text: 'Thank you so much, we will tell the team!', reason: REASON })).content);
  assert.equal(second.draftId, a.draftId);
  assert.equal(second.created, false);
  assert.equal(second.revisions, 1);

  const drafts = await ReviewReplyDraft.find({ projectId: P }).lean();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].status, 'draft');
  assert.equal(drafts[0].text, 'Thank you so much, we will tell the team!');
  assert.equal(drafts[0].googleReviewId, 'g-1');
  assert.equal(String(drafts[0].runId), RUN);
  assert.equal(drafts[0].createdBy.kind, 'agent');
  assert.deepEqual(await Review.collection.findOne({ _id: insertedId }), reviewBefore, 'the review itself is untouched');
});

test('a posted or discarded draft does not block a new one; only one OPEN draft per review is possible', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const { insertedId } = await Review.collection.insertOne(review({ google_review_id: 'g-2', reply: { comment: null } }));
  await ReviewReplyDraft.create({ projectId: P, reviewId: insertedId, googleReviewId: 'g-2', text: 'old', status: 'discarded', createdBy: { kind: 'agent' } });
  const r = await reg().runTool(ctx, 'draft_review_reply', { reviewId: String(insertedId), text: 'A fresh draft.', reason: REASON });
  assert.equal(JSON.parse(r.content).created, true);
  await assert.rejects(ReviewReplyDraft.create({ projectId: P, reviewId: insertedId, googleReviewId: 'g-2', text: 'dup', status: 'draft', createdBy: { kind: 'agent' } }), (e) => e.code === 11000);
});

test('already replied, another project\'s review, another location: refused, nothing stored', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const replied = await Review.collection.insertOne(review({ google_review_id: 'g-3', reply: { comment: 'Thanks!', update_time: new Date() } }));
  const other = await Review.collection.insertOne(review({ project_id: new mongoose.Types.ObjectId(), google_review_id: 'g-4' }));
  const elsewhere = await Review.collection.insertOne(review({ google_review_id: 'g-5', business_location_id: 'locations/9' }));
  const count = await ReviewReplyDraft.countDocuments({});
  const run = async (id) => (await reg().runTool(ctx, 'draft_review_reply', { reviewId: String(id), text: 'Hello there.', reason: REASON })).code;
  assert.equal(await run(replied.insertedId), 'ALREADY_REPLIED');
  assert.equal(await run(other.insertedId), 'TARGET_NOT_FOUND');
  assert.equal(await run(elsewhere.insertedId), 'TARGET_NOT_FOUND');
  assert.equal(await ReviewReplyDraft.countDocuments({}), count);
});

test('retention: drafts expire 30 days after their LAST change (create, revision, posted, discarded) via a TTL index', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const { REVIEW_REPLY_DRAFT_RETENTION_DAYS } = await import('../../model/ReviewReplyDraft.js');
  assert.equal(REVIEW_REPLY_DRAFT_RETENTION_DAYS, 30);
  const DAY = 24 * 3600 * 1000;
  const near30 = (d, label) => { const ms = new Date(d).getTime() - Date.now(); assert.ok(ms > 30 * DAY - 60_000 && ms <= 30 * DAY + 1000, `${label}: ${ms}`); };

  const ttl = (await ReviewReplyDraft.collection.indexes()).find((i) => i.name === 'retention');
  assert.deepEqual({ key: ttl.key, expireAfterSeconds: ttl.expireAfterSeconds }, { key: { expiresAt: 1 }, expireAfterSeconds: 0 });

  const { insertedId } = await Review.collection.insertOne(review({ google_review_id: 'g-ttl', reply: { comment: null } }));
  const created = JSON.parse((await reg().runTool(ctx, 'draft_review_reply', { reviewId: String(insertedId), text: 'First draft.', reason: REASON })).content);
  const id = created.draftId;
  near30((await ReviewReplyDraft.findById(id).lean()).expiresAt, 'created');

  // Age it, then each kind of change moves the expiry back to 30 days from now.
  const age = () => ReviewReplyDraft.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { expiresAt: new Date(Date.now() + DAY) } });
  await age();
  await reg().runTool(ctx, 'draft_review_reply', { reviewId: String(insertedId), text: 'Second draft.', reason: REASON });
  near30((await ReviewReplyDraft.findById(id).lean()).expiresAt, 'revision');

  await age();
  await ReviewReplyDraft.updateOne({ _id: id }, { $set: { status: 'posted' } });
  near30((await ReviewReplyDraft.findById(id).lean()).expiresAt, 'posted');

  await age();
  const doc = await ReviewReplyDraft.findById(id);
  doc.status = 'discarded';
  await doc.save();
  near30((await ReviewReplyDraft.findById(id).lean()).expiresAt, 'discarded');
});
