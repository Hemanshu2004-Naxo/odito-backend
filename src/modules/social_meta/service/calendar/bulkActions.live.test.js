import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import mongoose from 'mongoose';

import '../../testSupport/storedMedia.js';
import SeoProject from '../../../app_user/model/SeoProject.js';
import SocialAccount from '../../model/SocialAccount.js';
import SocialAIStrategy from '../../model/SocialAIStrategy.js';
import SocialBusinessProfile from '../../model/SocialBusinessProfile.js';
import SocialContentCalendar from '../../model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../model/SocialContentCalendarItem.js';
import SocialPublication from '../../model/SocialPublication.js';
import SocialPostApproval from '../../model/SocialPostApproval.js';
import SocialDesignGeneration from '../../model/SocialDesignGeneration.js';
import SocialApprovalSettings from '../../model/SocialApprovalSettings.js';
import adapters from '../platformAdapters/index.js';
import { updateProfile } from '../socialBusinessProfileService.js';
import { startGeneration as startStrategy, setProviderOverride as setStrategyProvider, resetProviderOverride as resetStrategyProvider } from '../aiStrategy/socialAIStrategyService.js';
import { startCalendarGeneration, setCalendarProviderOverride, resetCalendarProviderOverride } from './socialContentCalendarService.js';
import { getItem, approvePost } from './socialContentCalendarItemService.js';
import { updateApprovalSettings } from '../approvalWorkflow.js';
import { previewBulkApprove, bulkApprove, previewBulkDesign, startBulkDesign, bulkDesignStatus, stopBulkPumps } from './bulkActions.js';
import { setDesignProviderOverride, resetDesignProviderOverride } from '../aiDesign/socialDesignGenerationService.js';
import { setBriefProviderOverride } from '../aiDesign/concept/creativeBrief.js';
import { setQualityProviderOverride } from '../aiDesign/concept/conceptQuality.js';
import { validRawStrategy, mockProvider, mockCalendarProvider } from '../../testSupport/aiStrategyFixtures.js';
import { scriptedClaude, scriptedImageProvider } from '../../testSupport/scriptedDesignProviders.js';
import { removeStoredTestMedia } from '../../testSupport/storedMedia.js';
import { removeProjectMedia } from '../../testSupport/designFixtures.js';

/**
 * Bulk "Approve" and bulk "Generate designs" on real MongoDB (AI and images scripted, Meta never called). Both are built from the
 * single-post operations: the same approval record per post, one design job per post, a queue that respects the concurrency limit,
 * and a retry after a partial failure that never queues (or charges) a post twice.
 */

// the queue: one design at a time, polled quickly (read per call, so setting it here is enough)
process.env.SOCIAL_AI_DESIGN_BULK_CONCURRENCY = '1';
process.env.SOCIAL_AI_DESIGN_BULK_PUMP_MS = '100';

let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 1500 });
    mongoAvailable = true;
    await Promise.all([SocialContentCalendar.init(), SocialContentCalendarItem.init(), SocialAIStrategy.init(), SocialPublication.init(), SocialPostApproval.init(), SocialDesignGeneration.init()]);
  } catch { mongoAvailable = false; }
});
after(async () => {
  stopBulkPumps();
  resetCalendarProviderOverride(); resetStrategyProvider(); resetDesignProviderOverride(); setBriefProviderOverride(null); setQualityProviderOverride(null);
  if (mongoAvailable) await mongoose.connection.close();
});

const addDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const ok = (r) => { assert.equal(r.success, true, JSON.stringify(r.error)); return r; };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The scripted design models, with a switch that makes the creative-brief model fail (an AI outage) while it is on. */
function switchableProviders() {
  const { brief, qc } = scriptedClaude();
  const image = scriptedImageProvider();
  const outage = { on: false, failedCalls: 0, projectId: null, since: 0 };
  // a total outage (text and image models) that lasts until one design job has failed because of it - with one job at a time,
  // that is exactly the first job - or 60 s at most
  const down = async () => {
    if (outage.on && outage.projectId && await SocialDesignGeneration.exists({ project_id: outage.projectId, status: 'failed' })) outage.on = false;
    if (outage.on && Date.now() - outage.since > 60000) outage.on = false;
    if (outage.on) { outage.failedCalls += 1; return true; }
    return false;
  };
  const err = () => Object.assign(new Error('The AI service is unavailable.'), { code: 'AI_UNAVAILABLE', status: 503 });
  const realBrief = brief.generateStructured.bind(brief);
  brief.generateStructured = async (req) => { if (await down()) throw err(); return realBrief(req); };
  const realImage = image.generateImage.bind(image);
  image.generateImage = async (req) => { if (await down()) throw err(); return realImage(req); };
  return { brief, qc, image, outage };
}

describe('Bulk approve + bulk design (real MongoDB, scripted AI, Meta never called)', () => {
  let userId; let project; let pid; let metaCalls; let original; let realConsole; let image; let providers;

  beforeEach(async () => {
    if (!mongoAvailable) return;
    userId = new mongoose.Types.ObjectId();
    project = await SeoProject.create({ user_id: userId, project_name: `Bulk ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`, main_url: 'https://eyes.example.com', seo_scope: 'local', keywords: ['k'], description: 'Family eye clinic', industry: 'Optometrist' });
    pid = String(project._id);
    await updateProfile(pid, userId, { audience: { primary: 'Families' }, goals: ['More bookings'], toneOfVoice: { primary: 'Warm' } });
    setStrategyProvider(mockProvider({ behavior: () => validRawStrategy() }));
    ok({ success: (await startStrategy(pid, userId, { background: false })).generation.status === 'ready' });
    resetStrategyProvider();
    setCalendarProviderOverride(mockCalendarProvider());
    const r = await startCalendarGeneration(pid, userId, { startDate: addDays(1), endDate: addDays(14), postsPerWeek: 3, platforms: ['instagram'], distributionMode: 'balanced' }, { background: false });
    assert.equal(r.generation?.status, 'ready', JSON.stringify(r.error || r.generation));
    providers = switchableProviders();
    image = providers.image;
    setBriefProviderOverride(providers.brief); setQualityProviderOverride(providers.qc); setDesignProviderOverride(image);
    metaCalls = [];
    original = {};
    for (const p of ['facebook', 'instagram']) for (const m of ['publish', 'remove', 'reconcile']) { original[`${p}.${m}`] = adapters[p][m]; adapters[p][m] = async () => { metaCalls.push(`${p}.${m}`); return { success: false }; }; }
    realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    if (!process.env.SHOW_LOGS) for (const k of Object.keys(realConsole)) console[k] = () => {};
  });

  afterEach(async () => {
    stopBulkPumps();
    if (realConsole) for (const k of Object.keys(realConsole)) console[k] = realConsole[k];
    resetCalendarProviderOverride(); resetDesignProviderOverride(); setBriefProviderOverride(null); setQualityProviderOverride(null);
    for (const key of Object.keys(original || {})) { const [p, m] = key.split('.'); adapters[p][m] = original[key]; }
    if (!mongoAvailable) return;
    // let a design still running in the background finish before its records are removed
    for (let i = 0; i < 100 && await SocialDesignGeneration.countDocuments({ project_id: project._id, active: true }); i += 1) await sleep(100);
    const id = project._id;
    await Promise.all([
      SocialContentCalendarItem.deleteMany({ project_id: id }), SocialContentCalendar.deleteMany({ project_id: id }), SocialAIStrategy.deleteMany({ project_id: id }),
      SocialBusinessProfile.deleteMany({ project_id: id }), SocialPublication.deleteMany({ project_id: id }), SocialPostApproval.collection.deleteMany({ project_id: id }),
      SocialDesignGeneration.deleteMany({ project_id: id }), SocialApprovalSettings.deleteMany({ project_id: id }), SocialAccount.deleteMany({ project_id: id }),
    ]);
    await SeoProject.deleteMany({ _id: id });
    await removeProjectMedia(pid); removeStoredTestMedia(pid);
  });

  const items = async () => (await SocialContentCalendarItem.find({ project_id: project._id }).sort({ contentDate: 1, order: 1 }).lean()).map((d) => String(d._id));
  const stageOf = async (id) => (await getItem(pid, id)).item.stage;
  const approveAll = async (ids) => ok(await bulkApprove(pid, userId, { items: await Promise.all(ids.map(async (itemId) => ({ itemId, expectedRevision: (await getItem(pid, itemId)).item.revision }))) }));
  /** Waits until no chosen post is queued or being designed (read from the posts, like the calendar does). */
  async function settled(ids) {
    for (let i = 0; i < 600; i += 1) {
      const stages = await Promise.all(ids.map(stageOf));
      const queued = await SocialDesignGeneration.countDocuments({ project_id: project._id, active: true });
      if (!queued && stages.every((st) => st !== 'designing')) { await sleep(150); if (!await SocialDesignGeneration.countDocuments({ project_id: project._id, active: true })) return; }
      await sleep(100);
    }
    assert.fail('the design queue did not finish');
  }

  test('B1: approve - the preview lists the drafts and says why each other post is left out; approving reuses the single-post operation, one result per post', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const [a, b, c] = await items();
    const first = ok(await approvePost(pid, userId, c, { expectedRevision: (await getItem(pid, c)).item.revision }));
    assert.equal(first.item.stage, 'ready_for_design');

    const preview = ok(await previewBulkApprove(pid, { itemIds: [a, b, c] }));
    assert.deepEqual(preview.eligible.map((e) => e.itemId), [a, b]);
    assert.deepEqual(preview.excluded.map((e) => [e.itemId, e.reason]), [[c, 'Already approved.']]);

    // b changes in another tab after the preview: only b is refused, the others go through
    const bItem = (await getItem(pid, b)).item;
    const seen = preview.eligible.map((e) => ({ itemId: e.itemId, expectedRevision: e.revision }));
    await SocialContentCalendarItem.updateOne({ _id: b }, { $inc: { revision: 1 } });
    const r = ok(await bulkApprove(pid, userId, { items: [...seen, { itemId: a, expectedRevision: preview.eligible[0].revision }] }));
    assert.equal(r.results.length, 2, 'a repeated id is acted on once');
    assert.deepEqual(r.results.map((x) => [x.itemId, x.ok, x.code || x.stage]), [[a, true, 'ready_for_design'], [b, false, 'ITEM_CONFLICT']]);
    assert.equal(r.approved, 1);
    assert.equal(bItem.stage, 'draft');
    assert.equal(await stageOf(b), 'draft');

    // approving again is harmless: already approved, no second approval record and no second post
    const again = ok(await bulkApprove(pid, userId, { items: [{ itemId: a, expectedRevision: (await getItem(pid, a)).item.revision }] }));
    assert.equal(again.results[0].alreadyApproved, true);
    assert.equal(await SocialPostApproval.countDocuments({ item_id: a }), 1);
    assert.equal(await SocialPublication.countDocuments({ 'generation.calendarItemId': new mongoose.Types.ObjectId(a) }), 1);
    assert.equal(await SocialDesignGeneration.countDocuments({ project_id: project._id }), 0, 'approval never starts a design');
    assert.deepEqual(metaCalls, []);
  });

  test('B2: a project requiring a wording review: bulk approval sends each post to the wording review, never to design', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    ok(await updateApprovalSettings(pid, userId, { separateWordingReview: true }));
    const [a, b] = await items();
    const r = await approveAll([a, b]);
    assert.deepEqual(r.results.map((x) => x.stage), ['wording_review', 'wording_review']);
    const design = ok(await previewBulkDesign(pid, { itemIds: [a, b] }));
    assert.equal(design.eligible.length, 0);
    assert.deepEqual(design.excluded.map((e) => e.reason), ['Waiting for the wording review.', 'Waiting for the wording review.']);
  });

  test('B3: design - 3 selected, 2 qualify: the preview counts only the eligible posts, explains the third, and reports credits honestly', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const [a, b, c] = await items();
    await approveAll([a, b]);
    const p = ok(await previewBulkDesign(pid, { itemIds: [a, b, c] }));
    assert.equal(p.posts, 2);
    assert.deepEqual(p.eligible.map((e) => e.itemId), [a, b]);
    assert.deepEqual(p.excluded.map((e) => [e.itemId, e.reason]), [[c, 'Not approved yet. Approve the post first.']]);
    assert.equal(p.credits.known, false);
    assert.equal(await SocialDesignGeneration.countDocuments({ project_id: project._id }), 0, 'a preview writes nothing');
  });

  test('B4: start queues one job per eligible post; a double click queues nothing twice; the queue runs within the limit and every design uses its approval', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const [a, b, c] = await items();
    await approveAll([a, b]);
    const [first, second] = await Promise.all([startBulkDesign(pid, userId, { itemIds: [a, b, c] }), startBulkDesign(pid, userId, { itemIds: [a, b, c] })]);
    ok(first); ok(second);
    const queuedTotal = first.queued.length + second.queued.length;
    assert.equal(queuedTotal, 2, 'each post is queued exactly once across both clicks');
    assert.equal(first.skipped.length + second.skipped.length, 2);
    assert.deepEqual(first.excluded.map((e) => e.itemId), [c]);

    // never more than BULK_CONCURRENCY (1) running at once
    let maxRunning = 0;
    for (let i = 0; i < 600; i += 1) {
      const s = ok(await bulkDesignStatus(pid));
      maxRunning = Math.max(maxRunning, s.running);
      if ((await stageOf(a)) === 'design_ready' && (await stageOf(b)) === 'design_ready') break;
      await sleep(50);
    }
    assert.ok(maxRunning <= 1, `at most one design ran at a time (saw ${maxRunning})`);
    for (const id of [a, b]) {
      assert.equal(await stageOf(id), 'design_ready');
      const [pub] = await SocialPublication.find({ 'generation.calendarItemId': new mongoose.Types.ObjectId(id) }).lean();
      assert.equal(String(pub.design.approvalId), String(pub.generation.approvalId), 'made from the approved words');
      assert.equal(await SocialDesignGeneration.countDocuments({ publication_id: pub._id, status: 'ready' }), 1, 'one design run (one charge) per post');
    }
    assert.equal(await stageOf(c), 'draft', 'the post that was not approved was left alone');
    assert.deepEqual(metaCalls, []);
  });

  test('B5: a partial failure is retried without duplicates: only the failed post is queued again, the finished one is not run (or charged) twice', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const [a, b] = await items();
    await approveAll([a, b]);
    // The design path survives a model outage through its fallbacks (verified: even with every text and image call failing it still
    // makes a design), so the partial failure is set up the way a failed or crashed run leaves it: b's bulk run finished, a's run
    // ended `failed` (an inactive record, no media on the post).
    const failedId = a; const doneId = b;
    ok(await startBulkDesign(pid, userId, { itemIds: [doneId] }));
    await settled([doneId]);
    assert.equal(await stageOf(doneId), 'design_ready');
    const [failedPub] = await SocialPublication.find({ 'generation.calendarItemId': new mongoose.Types.ObjectId(failedId) }).lean();
    await SocialDesignGeneration.create({
      project_id: project._id, publication_id: failedPub._id, status: 'failed', active: false, mode: 'studio', platform: failedPub.platform, contentVersion: failedPub.contentVersion,
      baseDesignVersion: failedPub.designVersion || 1, baseApprovalState: 'content_approved', approvalId: failedPub.generation.approvalId, bulkId: 'earlier-run',
      failure: { code: 'GENERATION_FAILED', message: 'The image service did not answer.', at: new Date() },
    });
    assert.equal(await stageOf(failedId), 'ready_for_design', 'a failed run leaves the post ready for a new design');
    const callsBefore = image.calls.length;

    const retry = ok(await startBulkDesign(pid, userId, { itemIds: [a, b] }));
    assert.deepEqual(retry.queued.map((q) => q.itemId), [failedId]);
    assert.deepEqual(retry.excluded.map((e) => [e.itemId, e.reason]), [[doneId, 'Already has a design waiting for your review.']]);
    await settled([a, b]);
    assert.equal(await stageOf(failedId), 'design_ready');
    const [donePub] = await SocialPublication.find({ 'generation.calendarItemId': new mongoose.Types.ObjectId(doneId) }).lean();
    assert.equal(await SocialDesignGeneration.countDocuments({ publication_id: donePub._id, status: 'ready' }), 1, 'the finished post was not designed again');
    assert.ok(image.calls.length > callsBefore, 'the retried post called the image model');
  });

  test('B6: invalid requests are refused before anything is read or written', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    assert.equal((await previewBulkApprove(pid, { itemIds: [] })).error.code, 'INVALID_BODY');
    assert.equal((await previewBulkDesign(pid, { itemIds: ['nope'] })).error.code, 'INVALID_FIELD');
    assert.equal((await bulkApprove(pid, userId, { items: Array.from({ length: 101 }, () => ({ itemId: String(new mongoose.Types.ObjectId()) })) })).error.code, 'INVALID_BODY');
    // another project's post is reported as not found, never acted on
    const other = new mongoose.Types.ObjectId();
    const p = ok(await previewBulkApprove(pid, { itemIds: [String(other)] }));
    assert.deepEqual(p.excluded.map((e) => e.reason), ['This post was not found.']);
  });
});
