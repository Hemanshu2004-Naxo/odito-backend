import mongoose from 'mongoose';
import SocialContentCalendarItem from '../../model/SocialContentCalendarItem.js';
import SocialPublication from '../../model/SocialPublication.js';
import SocialDesignGeneration from '../../model/SocialDesignGeneration.js';

/**
 * The two places a calendar item and a publication meet, kept in a tiny module (models only) so the content generator
 * can import it without a cycle with the calendar item service, which itself starts content generation.
 *
 *   linkPublicationToItem      "this draft came from this plan item": records the reference and moves the PLANNING status
 *                              to content_generated. It never touches the publication, its approval state or its schedule,
 *                              and it can only add a reference inside the item's own project.
 *   loadPublicationSummaries   read-only: the state of the linked publications, which is the source of truth for everything
 *                              after "content generated" (review, approval, scheduling, publishing).
 */
const toId = (id) => (mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id);
const PRE_CONTENT = ['planned', 'edited', 'plan_approved', 'draft'];

export async function linkPublicationToItem({ projectId, itemId, publicationId }) {
  // ONE atomic update (a pipeline): the reference, the planning status and the revision move together, so a reader never
  // sees a linked publication on an item that still says "plan approved".
  const linked = await SocialContentCalendarItem.updateOne(
    { _id: toId(itemId), project_id: toId(projectId) },
    [{
      $set: {
        publicationIds: { $setUnion: [{ $ifNull: ['$publicationIds', []] }, [toId(publicationId)]] },
        status: { $cond: [{ $in: ['$status', PRE_CONTENT] }, 'content_generated', '$status'] },
        // a repeat (double click, retry) that finds the post already linked changes nothing, so it must not move the revision either
        revision: { $cond: [{ $in: [toId(publicationId), { $ifNull: ['$publicationIds', []] }] }, '$revision', { $add: [{ $ifNull: ['$revision', 0] }, 1] }] },
      },
    }],
    { updatePipeline: true },
  );
  return linked.matchedCount > 0;
}

/** Map<publicationId, { id, platform, status, approvalState, content }> for publications of THIS project only. */
export async function loadPublicationSummaries(projectId, publicationIds) {
  const ids = [...new Set((publicationIds || []).map(String))].filter((id) => mongoose.Types.ObjectId.isValid(id));
  const out = new Map();
  if (!ids.length) return out;
  const [docs, jobs] = await Promise.all([
    SocialPublication.find({ _id: { $in: ids }, project_id: toId(projectId) })
      .select('platform status approvalState content scheduledAt timezone media design contentVersion designVersion generation.approvalId generation.printedKey social_account_id').lean(),
    SocialDesignGeneration.find({ project_id: toId(projectId), publication_id: { $in: ids }, active: true }).select('publication_id').lean(),
  ]);
  const designing = new Set(jobs.map((j) => String(j.publication_id)));
  for (const d of docs) {
    out.set(String(d._id), {
      id: String(d._id), platform: d.platform, status: d.status, approvalState: d.approvalState ?? null, content: d.content || '',
      scheduledAt: d.scheduledAt ? new Date(d.scheduledAt).toISOString() : null, timezone: d.timezone || null,
      contentVersion: d.contentVersion ?? 1, designVersion: d.designVersion ?? 1,
      mediaCount: (d.media || []).length, media: (d.media || []).map((m) => ({ type: m.type, url: m.url })),
      // the design is current (made for this media) and from which approved wording; out of date = its printed text changed since
      designOutOfDate: !!d.design?.outOfDate, designPrintedKey: d.design?.printedKey || null,
      approvalId: d.generation?.approvalId ? String(d.generation.approvalId) : null,
      socialAccountId: d.social_account_id ? String(d.social_account_id) : null,
      designing: designing.has(String(d._id)),
    });
  }
  return out;
}

export default { linkPublicationToItem, loadPublicationSummaries };
