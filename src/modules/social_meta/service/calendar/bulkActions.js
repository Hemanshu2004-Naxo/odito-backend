import mongoose from 'mongoose';
import crypto from 'crypto';
import SocialContentCalendarItem from '../../model/SocialContentCalendarItem.js';
import SocialPublication from '../../model/SocialPublication.js';
import SocialDesignGeneration from '../../model/SocialDesignGeneration.js';
import { loadPublicationSummaries } from './calendarItemLinks.js';
import { itemStageOf, publicationStage } from './postApproval.js';
import { approvePost } from './socialContentCalendarItemService.js';
import { startPostDesign } from '../aiDesign/conceptStudioService.js';
import { LoggerUtil } from '../../../../utils/LoggerUtil.js';

/**
 * Bulk actions on calendar posts, built ONLY from the single-post operations (Section 5 of the redesign):
 *
 *   approve  each post goes through approvePost (the same checks, the same immutable approval record, the same one-post-per-platform
 *            rule): a double click or a retry approves nothing twice and makes no second post. One result per post.
 *   design   each eligible post gets ONE queued design job (the existing "one job in flight per post" unique index, so a retry or a
 *            second tab can never queue it twice). A per-project pump starts the queued jobs through the normal design path
 *            (startPostDesign -> the approved words), at most BULK_CONCURRENCY at a time per project and BULK_GLOBAL_MAX in this
 *            process, so the image provider's limits are respected. A job is only charged (its provider calls recorded) when it
 *            actually runs; a post whose design was made, is being made or is queued is excluded from a retry.
 *
 * Approval and design are separate actions: neither ever triggers the other.
 */

const EVENT = '[SOCIAL_BULK]';
const MAX_ITEMS = 100;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const BULK_CONCURRENCY = () => num(process.env.SOCIAL_AI_DESIGN_BULK_CONCURRENCY, 2);
export const BULK_GLOBAL_MAX = () => num(process.env.SOCIAL_AI_DESIGN_BULK_GLOBAL_MAX, 4);
const PUMP_INTERVAL_MS = () => num(process.env.SOCIAL_AI_DESIGN_BULK_PUMP_MS, 3000);

const toId = (id) => (mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : null);
const fail = (code, message, extra = {}) => ({ success: false, error: { code, message, ...extra } });
const PLATFORM = { facebook: 'Facebook', instagram: 'Instagram' };

// why a post is not part of a bulk action, in the customer's words
const APPROVE_EXCLUSION = {
  wording_review: 'Already approved; waiting for the wording review.',
  ready_for_design: 'Already approved.', designing: 'Already approved.', design_ready: 'Already approved.', design_out_of_date: 'Already approved.',
  ready_to_schedule: 'Already approved.', scheduled: 'Already scheduled.', published: 'Already published.', failed: 'Publishing failed; open it to retry.',
  removed: 'Removed from the calendar.',
};
const DESIGN_EXCLUSION = {
  draft: 'Not approved yet. Approve the post first.',
  wording_review: 'Waiting for the wording review.',
  designing: 'A design is already being made.',
  design_ready: 'Already has a design waiting for your review.',
  ready_to_schedule: 'The design is already approved.',
  scheduled: 'Already scheduled.', published: 'Already published.', failed: 'Publishing failed; open it to retry.', removed: 'Removed from the calendar.',
};

function readIds(itemIds) {
  if (!Array.isArray(itemIds) || !itemIds.length) return { error: fail('INVALID_BODY', 'Choose at least one post.') };
  if (itemIds.length > MAX_ITEMS) return { error: fail('INVALID_BODY', `Choose at most ${MAX_ITEMS} posts at a time.`) };
  const ids = [...new Set(itemIds.map(String))];
  if (ids.some((id) => !toId(id))) return { error: fail('INVALID_FIELD', 'A post id is not valid.', { field: 'itemIds' }) };
  return { ids };
}

/** The items (in the given order) with their linked posts and stages; ids of another project are reported as not found. */
async function loadItems(projectId, ids) {
  const docs = await SocialContentCalendarItem.find({ _id: { $in: ids.map(toId) }, project_id: toId(projectId) }).lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const summaries = await loadPublicationSummaries(projectId, docs.flatMap((d) => d.publicationIds || []));
  return ids.map((id) => {
    const doc = byId.get(id);
    if (!doc) return { id, missing: true };
    const pubs = (doc.publicationIds || []).map((p) => summaries.get(String(p))).filter(Boolean).map((p) => ({ ...p, stage: publicationStage(p) }));
    return { id, doc, pubs, stage: itemStageOf(doc, pubs) };
  });
}

const brief = (row) => ({ itemId: row.id, topic: row.doc?.topic || '', date: row.doc?.contentDate || null });

// ── approve ──────────────────────────────────────────────────────────────

/** Which of the chosen posts "Approve" would act on, and why each other one is left out. Nothing is written. */
export async function previewBulkApprove(projectId, { itemIds } = {}) {
  const read = readIds(itemIds);
  if (read.error) return read.error;
  const rows = await loadItems(projectId, read.ids);
  const eligible = []; const excluded = [];
  for (const row of rows) {
    if (row.missing) { excluded.push({ itemId: row.id, topic: '', reason: 'This post was not found.' }); continue; }
    if (row.stage === 'draft') eligible.push({ ...brief(row), revision: row.doc.revision ?? 0 });
    else excluded.push({ ...brief(row), stage: row.stage, reason: APPROVE_EXCLUSION[row.stage] || 'Not a draft.' });
  }
  return { success: true, eligible, excluded };
}

/**
 * Approves each post with the revision the customer SAW (`items: [{ itemId, expectedRevision }]`), one after the other through
 * approvePost. A post changed since the preview is refused with ITEM_CONFLICT (the customer reviews it again); one post's refusal
 * never stops the others. Returns one result per post.
 */
export async function bulkApprove(projectId, userId, { items } = {}) {
  if (!Array.isArray(items) || !items.length) return fail('INVALID_BODY', 'Choose at least one post.');
  if (items.length > MAX_ITEMS) return fail('INVALID_BODY', `Choose at most ${MAX_ITEMS} posts at a time.`);
  const seen = new Set();
  const results = [];
  for (const entry of items) {
    const itemId = String(entry?.itemId || '');
    if (!toId(itemId) || seen.has(itemId)) continue;
    seen.add(itemId);
    try {
      const r = await approvePost(projectId, userId, itemId, { expectedRevision: entry.expectedRevision });
      if (r.success) results.push({ itemId, ok: true, alreadyApproved: !!r.alreadyApproved, stage: r.item?.stage || null, topic: r.item?.topic || '' });
      else results.push({ itemId, ok: false, code: r.error.code, message: r.error.message });
    } catch (error) {
      LoggerUtil.error(`${EVENT} approve_failed`, { message: error.message }, { projectId: String(projectId), itemId });
      results.push({ itemId, ok: false, code: 'FAILED', message: 'Could not approve this post. Try again.' });
    }
  }
  const approved = results.filter((r) => r.ok && !r.alreadyApproved).length;
  LoggerUtil.info(`${EVENT} bulk_approve`, { event: 'bulk_approve', projectId: String(projectId), requested: items.length, approved, failed: results.filter((r) => !r.ok).length });
  return { success: true, results, approved };
}

// ── design ───────────────────────────────────────────────────────────────

/** The posts (one per platform) a bulk "Generate designs" would start, and the reason for every post left out. Nothing is written. */
export async function previewBulkDesign(projectId, { itemIds } = {}) {
  const read = readIds(itemIds);
  if (read.error) return read.error;
  const rows = await loadItems(projectId, read.ids);
  const eligible = []; const excluded = [];
  for (const row of rows) {
    if (row.missing) { excluded.push({ itemId: row.id, topic: '', reason: 'This post was not found.' }); continue; }
    const ready = row.pubs.filter((p) => ['ready_for_design', 'design_out_of_date'].includes(p.stage) && p.approvalId && p.status === 'draft');
    if (ready.length) {
      for (const p of ready) eligible.push({ ...brief(row), publicationId: p.id, platform: p.platform, contentVersion: p.contentVersion, regenerate: p.stage === 'design_out_of_date' });
      continue;
    }
    const stage = row.pubs.length ? row.stage : (row.stage === 'ready_for_design' ? 'draft' : row.stage);
    excluded.push({ ...brief(row), stage, reason: DESIGN_EXCLUSION[stage] || 'Not ready for a design.' });
  }
  return {
    success: true,
    eligible,
    excluded,
    posts: new Set(eligible.map((e) => e.itemId)).size,
    // honest: there is no credit or billing rule for social design generation today, so no estimate is invented
    credits: { known: false, message: 'Designs do not use credits on your plan today. Each design is made by the AI image service; there is no charge per design.' },
    concurrency: BULK_CONCURRENCY(),
  };
}

/**
 * Queues one design job per eligible post (re-checked now, never taken from the preview) and starts the pump. A post that already
 * has a job queued or running is skipped by the unique "in flight" index (E11000), so a double click, a second tab or a retry after
 * a partial failure queues nothing twice and runs (charges) nothing twice.
 */
export async function startBulkDesign(projectId, userId, { itemIds } = {}) {
  const preview = await previewBulkDesign(projectId, { itemIds });
  if (!preview.success) return preview;
  const bulkId = crypto.randomUUID();
  const pubIds = preview.eligible.map((e) => toId(e.publicationId));
  const pubs = new Map((await SocialPublication.find({ _id: { $in: pubIds }, project_id: toId(projectId) }).lean()).map((p) => [String(p._id), p]));
  const queued = []; const skipped = [];
  for (const e of preview.eligible) {
    const pub = pubs.get(e.publicationId);
    if (!pub) { skipped.push({ ...e, reason: 'This post was not found.' }); continue; }
    try {
      await SocialDesignGeneration.create({
        project_id: pub.project_id, publication_id: pub._id, status: 'queued', active: true, mode: 'studio', platform: pub.platform,
        contentVersion: pub.contentVersion, baseDesignVersion: pub.designVersion || 1, baseApprovalState: ['design_review', 'design_approved'].includes(pub.approvalState) ? pub.approvalState : 'content_approved',
        replaceApproved: pub.approvalState === 'design_approved', approvalId: pub.generation?.approvalId || null, queuedAt: new Date(), bulkId, requestedBy: userId || null,
      });
      queued.push(e);
    } catch (error) {
      if (error?.code !== 11000) throw error;
      skipped.push({ ...e, reason: 'A design is already being made.' });
    }
  }
  LoggerUtil.info(`${EVENT} bulk_design_queued`, { event: 'bulk_design_queued', projectId: String(projectId), bulkId, queued: queued.length, skipped: skipped.length });
  if (queued.length) ensureBulkPump(projectId);
  return { success: true, bulkId, queued, skipped, excluded: preview.excluded, credits: preview.credits };
}

/** The project's queued / running bulk jobs (the UI shows "Queued" and follows them). */
export async function bulkDesignStatus(projectId) {
  ensureBulkPump(projectId);
  const jobs = await SocialDesignGeneration.find({ project_id: toId(projectId), active: true }).select('publication_id status queuedAt bulkId').lean();
  return { success: true, queued: jobs.filter((j) => j.status === 'queued').length, running: jobs.filter((j) => j.status !== 'queued').length };
}

// ── the pump (in-process; resumed by any bulk call or calendar load after a restart) ──

const pumps = new Map(); // projectId -> timer

export function ensureBulkPump(projectId) {
  const key = String(projectId);
  if (pumps.has(key)) return;
  const timer = setInterval(() => { pumpOnce(key).catch((error) => LoggerUtil.error(`${EVENT} pump_failed`, { message: error.message }, { projectId: key })); }, PUMP_INTERVAL_MS());
  timer.unref?.();
  pumps.set(key, timer);
  pumpOnce(key).catch(() => {});
}

export function stopBulkPumps() {
  for (const t of pumps.values()) clearInterval(t);
  pumps.clear();
}

const running = (filter) => SocialDesignGeneration.countDocuments({ ...filter, active: true, status: { $in: ['generating', 'attaching'] } });

/** Starts queued jobs while there is room; stops the pump when nothing is queued any more. Exported for tests. */
export async function pumpOnce(projectId) {
  const pid = toId(projectId);
  for (;;) {
    const waiting = await SocialDesignGeneration.countDocuments({ project_id: pid, active: true, status: 'queued' });
    if (!waiting) { const t = pumps.get(String(projectId)); if (t) { clearInterval(t); pumps.delete(String(projectId)); } return; }
    if (await running({ project_id: pid }) >= BULK_CONCURRENCY() || await running({}) >= BULK_GLOBAL_MAX()) return;
    // claim the oldest queued job: removing it frees the post's "in flight" slot for the real job started next
    const job = await SocialDesignGeneration.findOneAndDelete({ project_id: pid, active: true, status: 'queued' }, { sort: { queuedAt: 1 } }).lean();
    if (!job) return;
    const pub = await SocialPublication.findOne({ _id: job.publication_id, project_id: pid }).lean();
    const result = pub
      ? await startPostDesign(String(projectId), job.requestedBy ? String(job.requestedBy) : null, { publicationId: String(pub._id), contentVersion: pub.contentVersion, replaceApproved: pub.approvalState === 'design_approved' }).catch((error) => fail('GENERATION_FAILED', error.message))
      : fail('NOT_FOUND', 'This post was not found.');
    if (!result.success) {
      // keep the reason where the post's design status is read (a failed, inactive record; no provider call was made)
      if (pub) {
        await SocialDesignGeneration.create({
          project_id: pid, publication_id: pub._id, status: 'failed', active: false, mode: 'studio', platform: pub.platform, contentVersion: pub.contentVersion,
          baseDesignVersion: pub.designVersion || 1, baseApprovalState: job.baseApprovalState, approvalId: job.approvalId, bulkId: job.bulkId, requestedBy: job.requestedBy,
          failure: { code: result.error.code, message: result.error.message, at: new Date() },
        }).catch(() => {});
      }
      LoggerUtil.warn(`${EVENT} bulk_design_not_started`, { event: 'bulk_design_not_started', projectId: String(projectId), publicationId: String(job.publication_id), code: result.error?.code });
    } else {
      LoggerUtil.info(`${EVENT} bulk_design_started`, { event: 'bulk_design_started', projectId: String(projectId), publicationId: String(job.publication_id), bulkId: job.bulkId, alreadyRunning: !!result.alreadyRunning });
    }
  }
}

export default { previewBulkApprove, bulkApprove, previewBulkDesign, startBulkDesign, bulkDesignStatus, ensureBulkPump, pumpOnce, stopBulkPumps };
