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
import { startCalendarGeneration, getCalendarState, setCalendarProviderOverride, resetCalendarProviderOverride } from './socialContentCalendarService.js';
import { getItem, updateItem, approvePost, removeItem, restoreItem, getItemApproval } from './socialContentCalendarItemService.js';
import { updateApprovalSettings, submitDesign } from '../approvalWorkflow.js';
import { schedulePublication, attachGeneratedDesign, updatePublication, getPublication } from '../socialPublishingService.js';
import { setDesignProviderOverride, resetDesignProviderOverride } from '../aiDesign/socialDesignGenerationService.js';
import { startPostDesign } from '../aiDesign/conceptStudioService.js';
import { setBriefProviderOverride } from '../aiDesign/concept/creativeBrief.js';
import { setQualityProviderOverride } from '../aiDesign/concept/conceptQuality.js';
import { validRawStrategy, mockProvider, mockCalendarProvider } from '../../testSupport/aiStrategyFixtures.js';
import { scriptedClaude, scriptedImageProvider } from '../../testSupport/scriptedDesignProviders.js';
import { storedTestMediaUrl, removeStoredTestMedia } from '../../testSupport/storedMedia.js';
import { removeProjectMedia } from '../../testSupport/designFixtures.js';

/**
 * "Approve post" end to end on real MongoDB (AI scripted, Meta never called): one calendar post goes from a draft with NO social account
 * connected -> edited caption / cover / one slide -> approved (an immutable record of exactly what was approved and by whom, one linked
 * post per platform) -> designed from the approved words -> scheduled to an account chosen then. Plus the races and edits around it.
 */

let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 1500 });
    mongoAvailable = true;
    await Promise.all([SocialContentCalendar.init(), SocialContentCalendarItem.init(), SocialAIStrategy.init(), SocialPublication.init(), SocialPostApproval.init(), SocialDesignGeneration.init()]);
  } catch { mongoAvailable = false; }
});
after(async () => {
  resetCalendarProviderOverride(); resetStrategyProvider(); resetDesignProviderOverride(); setBriefProviderOverride(null); setQualityProviderOverride(null);
  if (mongoAvailable) await mongoose.connection.close();
});

const addDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const CAPTION = ['Getting ready for your eye appointment? Here is what to bring.', '', '1. Your current glasses or contact lenses', '2. A list of the medicines you take', '3. Your insurance card', '', 'Book your visit today.'].join('\n');
const ok = (r) => { assert.equal(r.success, true, JSON.stringify(r.error)); return r; };

describe('Approve post (real MongoDB, scripted AI, Meta never called)', () => {
  let userId; let project; let pid; let calendar; let metaCalls; let original; let realConsole;

  beforeEach(async () => {
    if (!mongoAvailable) return;
    userId = new mongoose.Types.ObjectId();
    project = await SeoProject.create({ user_id: userId, project_name: `Approve ${Date.now()} ${Math.random().toString(36).slice(2, 8)}`, main_url: 'https://eyes.example.com', seo_scope: 'local', keywords: ['k'], description: 'Family eye clinic', industry: 'Optometrist' });
    pid = String(project._id);
    await updateProfile(pid, userId, { audience: { primary: 'Families' }, goals: ['More bookings'], toneOfVoice: { primary: 'Warm' } });
    setStrategyProvider(mockProvider({ behavior: () => validRawStrategy() }));
    ok({ success: (await startStrategy(pid, userId, { background: false })).generation.status === 'ready' });
    resetStrategyProvider();
    metaCalls = [];
    original = {};
    for (const p of ['facebook', 'instagram']) for (const m of ['publish', 'remove', 'reconcile']) { original[`${p}.${m}`] = adapters[p][m]; adapters[p][m] = async () => { metaCalls.push(`${p}.${m}`); return { success: false }; }; }
    realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    if (!process.env.SHOW_LOGS) for (const k of Object.keys(realConsole)) console[k] = () => {};
  });

  afterEach(async () => {
    if (realConsole) for (const k of Object.keys(realConsole)) console[k] = realConsole[k];
    resetCalendarProviderOverride(); resetDesignProviderOverride(); setBriefProviderOverride(null); setQualityProviderOverride(null);
    for (const key of Object.keys(original || {})) { const [p, m] = key.split('.'); adapters[p][m] = original[key]; }
    if (!mongoAvailable) return;
    const id = project._id;
    await Promise.all([
      SocialContentCalendarItem.deleteMany({ project_id: id }), SocialContentCalendar.deleteMany({ project_id: id }), SocialAIStrategy.deleteMany({ project_id: id }),
      SocialBusinessProfile.deleteMany({ project_id: id }), SocialPublication.deleteMany({ project_id: id }), SocialPostApproval.collection.deleteMany({ project_id: id }),
      SocialDesignGeneration.deleteMany({ project_id: id }), SocialApprovalSettings.deleteMany({ project_id: id }), SocialAccount.deleteMany({ project_id: id }),
    ]);
    await SeoProject.deleteMany({ _id: id });
    await removeProjectMedia(pid); removeStoredTestMedia(pid);
  });

  /** A calendar planned for Instagram with NO account connected, and its first post turned into the eye-clinic carousel. */
  async function carouselPost() {
    setCalendarProviderOverride(mockCalendarProvider());
    const r = await startCalendarGeneration(pid, userId, { startDate: addDays(1), endDate: addDays(14), postsPerWeek: 3, platforms: ['instagram'], distributionMode: 'balanced' }, { background: false });
    assert.equal(r.generation?.status, 'ready', JSON.stringify(r.error || r.generation));
    calendar = await SocialContentCalendar.findOne({ project_id: project._id, status: 'ready' }).lean();
    const first = await SocialContentCalendarItem.findOne({ calendar_id: calendar._id }).sort({ contentDate: 1, order: 1 }).lean();
    const edited = ok(await updateItem(pid, userId, String(first._id), {
      expectedRevision: first.revision, platforms: ['instagram'], format: 'carousel', caption: CAPTION, hashtags: ['#EyeCare'], platformContent: [],
      onCreativeText: 'Your eye appointment checklist', slideTexts: ['Bring your glasses or lenses', 'List the medicines you take', 'Have your insurance card ready'], primaryCta: 'Book your visit',
    }));
    return edited.item;
  }
  const pubsOf = (itemId) => SocialPublication.find({ project_id: project._id, 'generation.calendarItemId': new mongoose.Types.ObjectId(itemId) }).lean();
  const igAccount = (over = {}) => SocialAccount.create({ user_id: userId, project_id: project._id, platform: 'instagram', platformAccountId: `ig_${Math.random().toString(36).slice(2, 8)}`, platformAccountName: 'Eye Clinic IG', accountType: 'business', pageId: 'pg1', accessToken: 'IG-SECRET', status: 'active', isActive: true, ...over });

  test('1: no account connected - plan, edit caption + cover + one slide, reload: every edit is kept', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const again = ok(await updateItem(pid, userId, item.id, { expectedRevision: item.revision, slideTexts: ['Bring your glasses or lenses', 'Write down the medicines you take', 'Have your insurance card ready'] })).item;
    const reloaded = ok(await getItem(pid, item.id)).item;
    assert.equal(reloaded.caption, CAPTION);
    assert.equal(reloaded.onCreativeText, 'Your eye appointment checklist');
    assert.deepEqual(reloaded.slideTexts, ['Bring your glasses or lenses', 'Write down the medicines you take', 'Have your insurance card ready']);
    assert.equal(reloaded.revision, again.revision);
    assert.equal(reloaded.stage, 'draft');
    assert.equal(await SocialAccount.countDocuments({ project_id: project._id }), 0, 'no account was needed');
  });

  test('2: Approve post records exactly what was approved and who approved it, and makes ONE linked post ready for design (no account)', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const r = ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    assert.equal(r.item.stage, 'ready_for_design');
    const rec = await SocialPostApproval.findById(r.approval.id).lean();
    assert.equal(String(rec.approvedBy), String(userId));
    assert.equal(rec.revision, item.revision);
    assert.equal(rec.inputs.coverText, 'Your eye appointment checklist');
    assert.deepEqual(rec.inputs.slideTexts, ['Bring your glasses or lenses', 'List the medicines you take', 'Have your insurance card ready']);
    assert.equal(rec.inputs.ctaText, 'Book your visit');
    assert.equal(rec.inputs.format, 'carousel');
    assert.equal(rec.inputs.copy[0].caption, CAPTION);
    assert.equal(rec.inputs.copy[0].text, `${CAPTION}\n\n#EyeCare`);
    const pubs = await pubsOf(item.id);
    assert.equal(pubs.length, 1);
    assert.equal(pubs[0].social_account_id, null, 'a draft without an account');
    assert.equal(pubs[0].approvalState, 'content_approved');
    assert.equal(String(pubs[0].contentApprovedBy), String(userId), 'the person approved the wording');
    assert.equal(pubs[0].content, `${CAPTION}\n\n#EyeCare`);
    assert.equal(String(pubs[0].generation.approvalId), r.approval.id);
    assert.equal((await getItemApproval(pid, item.id)).approval.inputs.coverText, 'Your eye appointment checklist');
    // immutable
    await assert.rejects(SocialPostApproval.updateOne({ _id: rec._id }, { $set: { 'inputs.coverText': 'changed' } }), /immutable/);
  });

  test('3: a double-clicked approve (two requests at once, same revision) creates ONE approval and ONE post', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const [a, b] = await Promise.all([approvePost(pid, userId, item.id, { expectedRevision: item.revision }), approvePost(pid, userId, item.id, { expectedRevision: item.revision })]);
    assert.equal(a.success && b.success, true, JSON.stringify([a.error, b.error]));
    assert.equal(await SocialPostApproval.countDocuments({ item_id: item.id }), 1);
    assert.equal((await pubsOf(item.id)).length, 1);
    const third = ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    assert.equal(third.alreadyApproved, true);
    assert.equal((await pubsOf(item.id)).length, 1);
  });

  test('4: an edit from a second tab withdraws the approval; the first tab approving its stale revision gets a conflict naming the post', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const approved = ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision })).item;
    // tab 2 edits the caption of the approved post
    const tab2 = ok(await updateItem(pid, userId, item.id, { expectedRevision: approved.revision, caption: `${CAPTION}\n\nSee you soon.` }));
    assert.equal(tab2.approvalRevoked, true);
    assert.equal(tab2.item.stage, 'draft');
    const [pub] = await pubsOf(item.id);
    assert.equal(pub.approvalState, 'plan_review');
    // tab 1 still shows the old revision and edits the cover
    const tab1 = await updateItem(pid, userId, item.id, { expectedRevision: approved.revision, onCreativeText: 'Other text' });
    assert.equal(tab1.error.code, 'ITEM_CONFLICT');
    assert.equal(tab1.error.item.id, item.id);
    assert.equal(tab1.error.item.stage, 'draft', 'the conflict carries the post that needs review');
    assert.match(tab1.error.item.contentId, /^[A-Z]{3}-P\d{2}$/);
  });

  test('5: a project requiring a separate wording review sends the approved post to wording review, not to design', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    ok(await updateApprovalSettings(pid, userId, { separateWordingReview: true }));
    const item = await carouselPost();
    const r = ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    assert.equal(r.item.stage, 'wording_review');
    const [pub] = await pubsOf(item.id);
    assert.equal(pub.approvalState, 'content_review');
    assert.equal(pub.contentApprovedBy, null);
  });

  test('6: the design is made from the APPROVED words: cover + each slide + CTA exactly, no AI headline, subline or labels; a late job after a re-approval is discarded', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const { brief, qc } = scriptedClaude();
    setBriefProviderOverride(brief); setQualityProviderOverride(qc); setDesignProviderOverride(scriptedImageProvider());
    const item = await carouselPost();
    ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    const [pub] = await pubsOf(item.id);
    const started = ok(await startPostDesign(pid, userId, { publicationId: String(pub._id), contentVersion: pub.contentVersion }, { background: false }));
    assert.equal(started.format, 'carousel');
    const rec = await SocialDesignGeneration.findById(started.generation.id).lean();
    assert.equal(rec.status, 'ready', JSON.stringify(rec.failure));
    assert.equal(String(rec.approvalId), String(pub.generation.approvalId));
    assert.deepEqual(rec.carousel.points.map((p) => p.text), ['Bring your glasses or lenses', 'List the medicines you take', 'Have your insurance card ready']);
    assert.equal(rec.carousel.pointsSource, 'approved');
    const slides = [...rec.slides].sort((a, b) => a.position - b.position);
    assert.deepEqual(slides.map((s) => s.concept.hook_headline), ['Your eye appointment checklist', 'Bring your glasses or lenses', 'List the medicines you take', 'Have your insurance card ready', 'Book your visit']);
    for (const s of slides) { assert.equal(s.concept.subline || '', ''); assert.deepEqual(s.concept.image_labels || [], []); assert.equal(s.status, 'ready'); }
    // the brief was told the fixed words
    assert.ok(brief.log.some((l) => /Your eye appointment checklist/.test(l.user)));
    const after = await SocialPublication.findById(pub._id).lean();
    assert.equal(after.media.length, 5);
    assert.equal(after.approvalState, 'design_review');
    assert.equal(String(after.design.approvalId), String(pub.generation.approvalId));
    assert.equal(after.design.outOfDate, false);

    // a job that started from THIS approval but finishes after the post was edited and approved again never lands
    const fresh = ok(await getItem(pid, item.id)).item;
    const edited = ok(await updateItem(pid, userId, item.id, { expectedRevision: fresh.revision, slideTexts: ['Bring your glasses', 'List the medicines you take', 'Have your insurance card ready'] })).item;
    ok(await approvePost(pid, userId, item.id, { expectedRevision: edited.revision }));
    const now = await SocialPublication.findById(pub._id).lean();
    const late = await attachGeneratedDesign(pid, String(pub._id), userId, { contentVersion: now.contentVersion, baseDesignVersion: now.designVersion, baseApprovalState: now.approvalState, media: [{ url: 'https://x/late.png', type: 'image' }], design: { generationId: rec._id }, approvalId: pub.generation.approvalId });
    assert.equal(late.error.code, 'STALE_APPROVAL');
    assert.equal((await SocialPublication.findById(pub._id).lean()).media.length, 5, 'nothing attached');
  });

  test('7: a slide edit after approval marks the design OUT OF DATE (kept, visible, not approvable); a caption-only edit can keep it', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const a1 = ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    const [pub] = await pubsOf(item.id);
    // a design made from approval 1
    const media = [1, 2, 3, 4, 5].map(() => ({ url: storedTestMediaUrl(pid), type: 'image' }));
    ok(await attachGeneratedDesign(pid, String(pub._id), userId, { contentVersion: pub.contentVersion, baseDesignVersion: pub.designVersion, baseApprovalState: pub.approvalState, media, design: { generationId: new mongoose.Types.ObjectId(), format: 'carousel' }, approvalId: pub.generation.approvalId }));
    ok(await submitDesign(pid, String(pub._id), userId));

    // caption-only edit: the printed text is unchanged -> "Keep current design" keeps it
    let cur = ok(await getItem(pid, item.id)).item;
    cur = ok(await updateItem(pid, userId, item.id, { expectedRevision: cur.revision, caption: `${CAPTION}\n\nSee you soon.` })).item;
    const designed = (await SocialPublication.findById(pub._id).lean()).design;
    assert.equal(designed.printedKey, cur.printedKey, 'the editor can offer Keep current design');
    ok(await approvePost(pid, userId, item.id, { expectedRevision: cur.revision, keepDesign: true }));
    let row = await SocialPublication.findById(pub._id).lean();
    assert.equal(row.approvalState, 'design_review');
    assert.equal(row.design.outOfDate, false);
    assert.equal(row.media.length, 5);
    assert.ok(row.content.includes('See you soon.'));

    // a slide edit: printed text changed -> out of date, still visible, cannot be approved or submitted
    cur = ok(await getItem(pid, item.id)).item;
    cur = ok(await updateItem(pid, userId, item.id, { expectedRevision: cur.revision, slideTexts: ['Bring your glasses', 'List the medicines you take', 'Have your insurance card ready'] })).item;
    assert.notEqual(cur.printedKey, designed.printedKey);
    const re = ok(await approvePost(pid, userId, item.id, { expectedRevision: cur.revision, keepDesign: true }));
    row = await SocialPublication.findById(pub._id).lean();
    assert.equal(row.design.outOfDate, true);
    assert.equal(row.media.length, 5, 'the old design stays visible');
    assert.equal(row.approvalState, 'content_approved');
    assert.equal(re.item.stage, 'design_out_of_date');
    assert.equal((await submitDesign(pid, String(pub._id), userId)).error.code, 'DESIGN_OUT_OF_DATE');
    assert.notEqual(re.approval.id, a1.approval.id);
  });

  test('8: scheduling asks for the account, binds it only for this project and platform, and keeps the planned time + timezone', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    await SocialApprovalSettings.create({ project_id: project._id, designApprovalRequired: false });
    const item = await carouselPost();
    ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    const [pub] = await pubsOf(item.id);
    const media = [1, 2, 3, 4, 5].map(() => ({ url: storedTestMediaUrl(pid), type: 'image' }));
    ok(await attachGeneratedDesign(pid, String(pub._id), userId, { contentVersion: pub.contentVersion, baseDesignVersion: pub.designVersion, baseApprovalState: pub.approvalState, media, design: { generationId: new mongoose.Types.ObjectId(), format: 'carousel' }, approvalId: pub.generation.approvalId }));
    ok(await submitDesign(pid, String(pub._id), userId));
    const when = new Date(Date.now() + 3 * 86400000).toISOString();
    assert.equal((await schedulePublication(pid, String(pub._id), userId, when, 'Asia/Kolkata')).error.code, 'ACCOUNT_REQUIRED');
    const fbOther = await SocialAccount.create({ user_id: userId, project_id: project._id, platform: 'facebook', platformAccountId: 'pg9', platformAccountName: 'Page', accountType: 'page', pageId: 'pg9', accessToken: 'FB', status: 'active', isActive: true });
    assert.equal((await schedulePublication(pid, String(pub._id), userId, when, 'Asia/Kolkata', { socialAccountId: String(fbOther._id) })).success, false, 'a Facebook Page cannot take an Instagram post');
    const otherProject = await SeoProject.create({ user_id: userId, project_name: `Other ${Date.now()}`, main_url: 'https://o.example', seo_scope: 'local', keywords: ['k'], description: 'x', industry: 'y' });
    const foreign = await SocialAccount.create({ user_id: userId, project_id: otherProject._id, platform: 'instagram', platformAccountId: 'igx', platformAccountName: 'Other IG', accountType: 'business', pageId: 'px', accessToken: 'X', status: 'active', isActive: true });
    assert.equal((await schedulePublication(pid, String(pub._id), userId, when, 'Asia/Kolkata', { socialAccountId: String(foreign._id) })).success, false, 'another project\'s account is refused');
    await SocialAccount.deleteOne({ _id: foreign._id }); await SeoProject.deleteOne({ _id: otherProject._id });
    const ig = await igAccount();
    const s = ok(await schedulePublication(pid, String(pub._id), userId, when, 'Asia/Kolkata', { socialAccountId: String(ig._id) }));
    assert.equal(s.publication.status, 'scheduled');
    assert.equal(s.publication.socialAccountId, String(ig._id));
    assert.equal(s.publication.timezone, 'Asia/Kolkata');
    assert.equal(new Date(s.publication.scheduledAt).toISOString(), when);
    assert.equal((await schedulePublication(pid, String(pub._id), userId, when, 'Asia/Kolkata', { socialAccountId: String(fbOther._id) })).error.code, 'ACCOUNT_MISMATCH');
    assert.deepEqual(metaCalls, []);
  });

  test('9: editing the wording of a SCHEDULED post explains the cancellation first; once confirmed the old revision can never publish', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    // a Facebook text post: no design step
    setCalendarProviderOverride(mockCalendarProvider());
    ok({ success: (await startCalendarGeneration(pid, userId, { startDate: addDays(1), endDate: addDays(14), postsPerWeek: 3, platforms: ['facebook'], distributionMode: 'balanced' }, { background: false })).generation.status === 'ready' });
    calendar = await SocialContentCalendar.findOne({ project_id: project._id, status: 'ready' }).lean();
    const doc = await SocialContentCalendarItem.findOne({ calendar_id: calendar._id }).sort({ contentDate: 1 }).lean();
    const text = ok(await updateItem(pid, userId, String(doc._id), { expectedRevision: doc.revision, format: 'text_post', platforms: ['facebook'] })).item;
    const approved = ok(await approvePost(pid, userId, text.id, { expectedRevision: text.revision }));
    assert.equal(approved.item.stage, 'ready_to_schedule');
    const [pub] = await pubsOf(text.id);
    const fb = await SocialAccount.create({ user_id: userId, project_id: project._id, platform: 'facebook', platformAccountId: 'pg2', platformAccountName: 'Clinic Page', accountType: 'page', pageId: 'pg2', accessToken: 'FB', status: 'active', isActive: true });
    ok(await schedulePublication(pid, String(pub._id), userId, new Date(Date.now() + 86400000).toISOString(), 'UTC', { socialAccountId: String(fb._id) }));
    let cur = ok(await getItem(pid, text.id)).item;
    assert.equal(cur.stage, 'scheduled');
    assert.equal(cur.locked, false, 'a scheduled post can still be edited (with confirmation)');
    // a date change is not an approved field: the schedule stays
    const refused = await updateItem(pid, userId, text.id, { expectedRevision: cur.revision, caption: 'A new caption for the clinic.' });
    assert.equal(refused.error.code, 'SCHEDULE_WILL_BE_CANCELLED');
    assert.equal((await SocialPublication.findById(pub._id).lean()).status, 'scheduled', 'nothing changed before confirmation');
    const done = ok(await updateItem(pid, userId, text.id, { expectedRevision: cur.revision, caption: 'A new caption for the clinic.', confirmUnschedule: true }));
    assert.equal(done.scheduleCancelled.length, 1);
    const row = await SocialPublication.findById(pub._id).lean();
    assert.equal(row.status, 'draft');
    assert.equal(row.scheduledAt, null);
    assert.equal(row.approvalState, 'plan_review');
    // the scheduler cannot pick it (status draft) and a manual publish is refused by the approval gate
    const blocked = await updatePublication(pid, String(pub._id), userId, { scheduledAt: new Date(Date.now() + 86400000).toISOString(), timezone: 'UTC' });
    assert.equal(blocked.success, false);
    cur = done.item;
    assert.equal(cur.stage, 'draft');
  });

  test('10: Remove from calendar - a draft can be undone; a scheduled post needs confirmation (its schedule is cancelled); a published post stays', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const removed = ok(await removeItem(pid, userId, item.id, { expectedRevision: item.revision }));
    assert.equal(removed.item.stage, 'removed');
    const state = await getCalendarState(pid, { userId });
    assert.equal(state.items.find((i) => i.id === item.id).stage, 'removed');
    const back = ok(await restoreItem(pid, userId, item.id, { expectedRevision: removed.item.revision }));
    assert.equal(back.item.stage, 'draft');

    const approved = ok(await approvePost(pid, userId, item.id, { expectedRevision: back.item.revision })).item;
    const [pub] = await pubsOf(item.id);
    await SocialPublication.updateOne({ _id: pub._id }, { $set: { status: 'scheduled', scheduledAt: new Date(Date.now() + 86400000), approvalState: 'design_approved' } });
    const cur = ok(await getItem(pid, item.id)).item;
    assert.equal((await removeItem(pid, userId, item.id, { expectedRevision: cur.revision })).error.code, 'SCHEDULE_WILL_BE_CANCELLED');
    const gone = ok(await removeItem(pid, userId, item.id, { expectedRevision: cur.revision, confirmCancelSchedule: true }));
    assert.equal(gone.cancelledPosts[0].wasScheduled, true);
    assert.equal((await SocialPublication.findById(pub._id).lean()).status, 'cancelled');
    assert.ok(approved);

    // published history stays
    const other = await SocialContentCalendarItem.findOne({ calendar_id: calendar._id, _id: { $ne: new mongoose.Types.ObjectId(item.id) } }).lean();
    const pubDoc = await SocialPublication.create({ project_id: project._id, social_account_id: null, platform: 'instagram', content: 'x', status: 'published', publishedAt: new Date(), createdBy: userId, generation: { source: 'calendar_plan', calendarItemId: other._id } });
    await SocialContentCalendarItem.updateOne({ _id: other._id }, { $set: { publicationIds: [pubDoc._id], status: 'content_generated' } });
    const o = ok(await getItem(pid, String(other._id))).item;
    assert.equal(o.stage, 'published');
    assert.equal((await removeItem(pid, userId, o.id, { expectedRevision: o.revision })).error.code, 'POST_PUBLISHED');
  });

  test('11: the content API refuses a caption edit of a calendar post (it is edited and re-approved in the calendar)', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    ok(await approvePost(pid, userId, item.id, { expectedRevision: item.revision }));
    const [pub] = await pubsOf(item.id);
    assert.equal((await updatePublication(pid, String(pub._id), userId, { content: 'sneaky edit' })).error.code, 'EDIT_IN_CALENDAR');
    assert.equal((await getPublication(pid, String(pub._id))).content, `${CAPTION}\n\n#EyeCare`);
  });

  test('12: approval is refused (and nothing created) when the image text is missing or the carousel has too few slides', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const cur = ok(await updateItem(pid, userId, item.id, { expectedRevision: item.revision, slideTexts: ['Only one slide'], caption: 'No list here. Book your visit today.' })).item;
    const r = await approvePost(pid, userId, item.id, { expectedRevision: cur.revision });
    assert.equal(r.error.code, 'SLIDES_REQUIRED');
    assert.equal(r.error.field, 'slideTexts');
    assert.equal(await SocialPostApproval.countDocuments({ item_id: item.id }), 0);
    assert.equal((await pubsOf(item.id)).length, 0);
    // a web address in the image text is allowed (2026-12-09): the save goes through; the design leaves the address out
    const withLink = ok(await updateItem(pid, userId, item.id, { expectedRevision: cur.revision, onCreativeText: 'Visit www.eyes.example.com' })).item;
    assert.equal(withLink.onCreativeText, 'Visit www.eyes.example.com');
  });

  test('12b: a web address on the image never blocks approval; the answer carries a note instead', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const item = await carouselPost();
    const cur = ok(await updateItem(pid, userId, item.id, { expectedRevision: item.revision, onCreativeText: 'Your eye check at eyes.example.com' })).item;
    const r = ok(await approvePost(pid, userId, item.id, { expectedRevision: cur.revision }));
    assert.ok(r.item.approvalId);
    assert.match(r.notes.join(' '), /left off the image/);
  });
});
