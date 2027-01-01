/**
 * Verification (design §5). Reads Mongo only; never calls a site, Google or DataForSEO. Outcome text is built here from
 * stored numbers; a model never writes it.
 *
 * Auto page fields (AUTO-TITLE / AUTO-META / AUTO-CTR): each written change is checked against the first crawl AFTER
 *   it was written (seo_page_data.scraped_at > executedAt): the crawled title / meta description must equal what the
 *   site stored (afterObserved). No later crawl -> pending. All match -> verified; any mismatch -> not_fixed.
 *   Linked tracked keywords: rank at detection vs the latest successful, non-stale desktop scan after the change.
 *   AUTO-CTR adds "too early" for clicks until there are 14 days of Search Console data after the change.
 * AUTO-ALT: the crawled page must show the image (src / srcset) with the alt Odito wrote.
 * DIY-GBP-POST: a LIVE post created since the start of the plan week.
 * DIY-REVIEW-REPLY: the task's reviews have replies (after a sync).
 * DIY-RANK-DROP: a successful, non-stale desktop scan newer than the scan the drop was detected from; back to the
 *   week-ago rank = verified.
 * DEV-BROKEN-LINKS: a crawl newer than the one the links were found in no longer reports the findings on those pages.
 * DIY-AUTHOR-PROFILE: a crawl newer than the task's evidence no longer reports author_name_bio / author_photo on those
 *   pages.
 */
import mongoose from 'mongoose';
import { normalizeUrlKey } from '../rules/urlKey.js';
import { parsePythonTime } from './contextLoader.js';
import { TOOL_FIELD, WIX_KEY, isWixTool, wixFieldsOf } from './fields.js';

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const WRITTEN = ['executed', 'verified'];
const firstText = (v) => (Array.isArray(v) ? (v.find((x) => typeof x === 'string') ?? null) : (typeof v === 'string' ? v : null));
const pathOf = (url) => { try { return new URL(url).pathname || '/'; } catch { return url; } };
const variantsOf = (urls) => [...new Set(urls)].flatMap((u) => [u, u.endsWith('/') ? u.slice(0, -1) : `${u}/`]);
/** The data time the task was detected from (its evidence source), else its creation time. */
const detectedAt = (task) => {
  const at = task.evidence?.sources?.[0]?.at;
  const d = at ? new Date(at) : null;
  return d && !Number.isNaN(d.getTime()) ? d : new Date(task.createdAt);
};
const urlKeyLoose = (u) => { try { const x = new URL(u); return `${x.hostname.replace(/^www\./, '')}${x.pathname}`; } catch { return u; } };

async function keywordMetrics(db, task, written) {
  const metrics = [];
  const linked = task.evidence?.values?.linkedKeywords || [];
  if (!linked.length || !written.length) return metrics;
  const firstWrite = new Date(Math.min(...written.map((c) => new Date(c.executedAt).getTime())));
  const rankDoc = await db.collection('seo_rankings_current').findOne({ project_id: task.projectId }, { projection: { 'keywords.keyword': 1, 'keywords.current_rank': 1, 'keywords.desktop_scan': 1 } });
  for (const l of linked.slice(0, 3)) {
    const kw = (rankDoc?.keywords || []).find((k) => k.keyword === l.keyword);
    const scan = kw?.desktop_scan;
    const at = scan?.last_successful_scan_at ? new Date(scan.last_successful_scan_at) : null;
    if (!kw || !scan || !['success', 'partial_success', 'not_found'].includes(scan.status) || scan.rank_stale === true || !at || at <= firstWrite) continue;
    metrics.push({ kind: 'keyword_rank', keyword: l.keyword, before: l.rank ?? null, after: kw.current_rank ?? null, checkedAt: at });
  }
  return metrics;
}

export async function verifyAutoFields(task, { db, changes, now = new Date() }) {
  const written = changes.filter((c) => WRITTEN.includes(c.status) && c.executedAt);
  if (!written.length) return { status: null, reasons: [], metrics: [], text: null };
  const pageUrlOf = (c) => (c.tool === 'image_alt' ? (task.targets.find((t) => t.url === c.target?.url)?.pageUrl || null) : c.target?.url);
  const pageUrls = written.map(pageUrlOf).filter(Boolean);
  const docs = await db.collection('seo_page_data').find({ projectId: task.projectId, url: { $in: variantsOf(pageUrls) } }, { projection: { url: 1, title: 1, 'meta_tags.description': 1, images: 1, scraped_at: 1 } }).toArray();
  const byKey = new Map(docs.map((d) => [normalizeUrlKey(d.url), d]));

  const perTarget = [];
  // One check per written field: a Wix change sets the field(s) in after.changed, each keyed in { title, description }.
  const checks = written.flatMap((c) => (isWixTool(c.tool)
    ? wixFieldsOf(c).map((field) => {
      const key = WIX_KEY[field];
      const seen = c.afterObserved && typeof c.afterObserved === 'object' ? c.afterObserved[key] : undefined;
      return { c, field, expected: seen ?? c.after?.[key] };
    })
    : [{ c, field: TOOL_FIELD[c.tool], expected: c.afterObserved ?? c.after }]));
  for (const { c, field, expected: want } of checks) {
    const pageUrl = pageUrlOf(c);
    const doc = pageUrl ? byKey.get(normalizeUrlKey(pageUrl)) : null;
    const crawledAt = parsePythonTime(doc?.scraped_at);
    const expected = clean(want);
    const label = field === 'image_alt' ? `${pathOf(c.target.url)} on ${pathOf(pageUrl || '')}` : pathOf(c.target.url);
    if (!doc || !crawledAt || crawledAt <= new Date(c.executedAt)) {
      perTarget.push({ url: c.target.url, field, state: 'pending', reason: `${label} has not been re-crawled since the change.` });
      continue;
    }
    let observed = null;
    if (field === 'title') observed = doc.title;
    else if (field === 'meta_description') observed = firstText(doc.meta_tags?.description);
    else if (field === 'image_alt') {
      const want = urlKeyLoose(c.target.url);
      const img = (doc.images || []).find((i) => [i?.src, i?.lazy_src, ...(Array.isArray(i?.srcset_urls) ? i.srcset_urls : [])].filter(Boolean).some((u) => urlKeyLoose(u) === want));
      observed = img ? (img.alt ?? '') : null;
      if (img === undefined) { perTarget.push({ url: c.target.url, field, state: 'pending', reason: `${label}: the image was not found on the re-crawled page.` }); continue; }
    }
    if (clean(observed) === expected) perTarget.push({ url: c.target.url, field, state: 'ok' });
    else perTarget.push({ url: c.target.url, field, state: 'mismatch', reason: `${label}: the crawl found a different value than the one Odito wrote.` });
  }

  const metrics = await keywordMetrics(db, task, written);
  if (task.catalogId === 'AUTO-CTR') {
    const firstWrite = new Date(Math.min(...written.map((c) => new Date(c.executedAt).getTime())));
    const days = Math.floor((now - firstWrite) / 86400000);
    metrics.push({ kind: 'ctr', status: days < 14 ? 'too_early' : 'pending', daysSinceChange: days, before: task.evidence?.values?.ctr ?? null });
  }
  const ok = perTarget.filter((t) => t.state === 'ok').length;
  const mismatch = perTarget.filter((t) => t.state === 'mismatch');
  const pending = perTarget.filter((t) => t.state === 'pending');
  let status = 'pending';
  if (mismatch.length) status = 'not_fixed';
  else if (!pending.length) status = 'verified';
  const noun = task.catalogId === 'AUTO-ALT' ? 'Alt text' : task.catalogId === 'AUTO-META' ? 'Meta description' : task.catalogId === 'AUTO-CTR' ? 'Snippet' : 'Title';
  const kwText = metrics.filter((m) => m.kind === 'keyword_rank').map((m) => `‘${m.keyword}’ ${m.before ? `#${m.before}` : 'not ranked'} → ${m.after ? `#${m.after}` : 'not in the checked range'} since the change`).join(' · ');
  const ctrText = metrics.some((m) => m.kind === 'ctr' && m.status === 'too_early') ? 'clicks: too early to measure' : '';
  const tail = [kwText, ctrText].filter(Boolean).join(' · ');
  const unit = task.catalogId === 'AUTO-ALT' ? 'image' : 'page';
  const text = status === 'verified'
    ? `${noun}${ok > 1 && noun !== 'Alt text' ? 's' : ''} fixed on ${ok} ${unit}${ok > 1 ? 's' : ''} (confirmed by the site crawl)${tail ? ` · ${tail}` : ''}`
    : status === 'not_fixed' ? `${mismatch.length} of ${perTarget.length} changes do not match what Odito wrote` : null;
  return { status, reasons: [...mismatch, ...pending].map((t) => t.reason), metrics, text, perTarget };
}

export async function verifyGbpPost(task, { db, plan }) {
  const since = plan?.periodStart ? new Date(plan.periodStart) : new Date(task.createdAt);
  const locationId = task.targets?.[0]?.refId || null;
  const match = { project_id: task.projectId, is_deleted: { $ne: true }, ...(locationId ? { business_location_id: locationId } : {}) };
  const post = await db.collection('business_profile_posts').find({ ...match, state: 'LIVE', create_time: { $gte: since } }).sort({ create_time: 1 }).limit(1).project({ create_time: 1 }).next();
  if (post) {
    const d = new Date(post.create_time);
    return { status: 'verified', reasons: [], metrics: [{ kind: 'gbp_post', createdAt: d }], text: `Posted on ${d.toISOString().slice(0, 10)}` };
  }
  if (!task.userMarkedDoneAt) return { status: null, reasons: [], metrics: [], text: null };
  const [stats] = await db.collection('business_profile_posts').aggregate([{ $match: match }, { $group: { _id: null, lastSeen: { $max: '$last_seen_at' } } }]).toArray();
  const synced = stats?.lastSeen ? new Date(stats.lastSeen) : null;
  if (!synced || synced < new Date(task.userMarkedDoneAt)) {
    return { status: 'pending', reasons: ['Business Profile posts have not been synced since you marked this done. Open Business Profile → Posts and sync.'], metrics: [], text: null };
  }
  return { status: 'not_fixed', reasons: ['The last Business Profile sync found no new post this week.'], metrics: [], text: 'No new post found yet' };
}

export async function verifyReviewReply(task, { db }) {
  const ids = (task.targets || []).filter((t) => t.kind === 'review' && mongoose.isValidObjectId(t.refId)).map((t) => new mongoose.Types.ObjectId(t.refId));
  if (!ids.length) return { status: null, reasons: [], metrics: [], text: null };
  const rows = await db.collection('business_profile_reviews').find({ _id: { $in: ids }, project_id: task.projectId }, { projection: { 'reply.comment': 1, is_deleted: 1, last_seen_at: 1 } }).toArray();
  const live = rows.filter((r) => r.is_deleted !== true);
  const replied = live.filter((r) => typeof r.reply?.comment === 'string' && r.reply.comment.trim()).length;
  const metrics = [{ kind: 'review_replies', replied, total: live.length }];
  if (live.length && replied === live.length) return { status: 'verified', reasons: [], metrics, text: `${replied} of ${live.length} replied` };
  if (!task.userMarkedDoneAt) return { status: replied ? 'pending' : null, reasons: [], metrics, text: replied ? `${replied} of ${live.length} replied` : null };
  const synced = live.reduce((m, r) => (r.last_seen_at && (!m || r.last_seen_at > m) ? r.last_seen_at : m), null);
  if (!synced || new Date(synced) < new Date(task.userMarkedDoneAt)) {
    return { status: 'pending', reasons: ['Reviews have not been synced since you marked this done. Open Business Profile → Reviews and sync.'], metrics, text: `${replied} of ${live.length} replied` };
  }
  return { status: 'not_fixed', reasons: ['Some reviews still have no reply.'], metrics, text: `${replied} of ${live.length} replied` };
}

export async function verifyRankDrop(task, { db }) {
  const v = task.evidence?.values || {};
  const doc = await db.collection('seo_rankings_current').findOne({ project_id: task.projectId }, { projection: { 'keywords.keyword': 1, 'keywords.current_rank': 1, 'keywords.desktop_scan': 1 } });
  const kw = (doc?.keywords || []).find((k) => k.keyword === v.keyword);
  const scan = kw?.desktop_scan;
  const at = scan?.last_successful_scan_at ? new Date(scan.last_successful_scan_at) : null;
  // A NEWER successful scan than the one the drop was detected from (not "newer than the task row": clock-independent).
  const since = v.checkedAt ? new Date(v.checkedAt) : detectedAt(task);
  if (!kw || !scan || !['success', 'partial_success', 'not_found'].includes(scan.status) || scan.rank_stale === true || !at || at <= since) {
    return task.userMarkedDoneAt ? { status: 'pending', reasons: ['Waiting for the next successful keyword scan.'], metrics: [], text: null } : { status: null, reasons: [], metrics: [], text: null };
  }
  const after = kw.current_rank ?? null;
  const metrics = [{ kind: 'keyword_rank', keyword: v.keyword, before: v.currentRank, after, checkedAt: at }];
  const text = `‘${v.keyword}’ #${v.currentRank} → ${after ? `#${after}` : 'not in the checked range'}`;
  if (Number.isInteger(after) && after <= v.weekAgoRank) return { status: 'verified', reasons: [], metrics, text: `${text} (back to #${v.weekAgoRank} or better)` };
  return { status: task.userMarkedDoneAt ? 'pending' : null, reasons: ['Not back to its earlier position yet; rankings can take a few weeks to move.'], metrics, text };
}

export async function verifyBrokenLinks(task, { db }) {
  // The broken_links audit rule was removed: no crawl can confirm those pages, and a missing finding is not a fix.
  if ((task.evidence?.values?.pages || []).some((p) => p.issueCode === 'broken_links')) {
    return { status: task.userMarkedDoneAt ? 'pending' : null, reasons: ['Odito no longer checks for broken links, so it cannot confirm this task.'], metrics: [], text: null };
  }
  const urls = (task.targets || []).map((t) => t.url).filter(Boolean);
  const lastAudit = await db.collection('audit_runs').find({ projectId: task.projectId, completedAt: { $ne: null } }).sort({ completedAt: -1 }).limit(1).project({ completedAt: 1 }).next();
  // A crawl newer than the one the broken links were found in.
  if (!lastAudit || new Date(lastAudit.completedAt) <= detectedAt(task)) {
    return task.userMarkedDoneAt ? { status: 'pending', reasons: ['Waiting for the next site crawl.'], metrics: [], text: null } : { status: null, reasons: [], metrics: [], text: null };
  }
  const open = await db.collection('seo_page_issues').countDocuments({ projectId: task.projectId, status: 'open', issue_code: '4xx_error_pages', page_url: { $in: variantsOf(urls) } });
  const fixed = urls.length - Math.min(open, urls.length);
  if (!open) return { status: 'verified', reasons: [], metrics: [{ kind: 'pages_fixed', fixed, total: urls.length }], text: `Fixed on ${urls.length} page${urls.length > 1 ? 's' : ''} (crawl ${new Date(lastAudit.completedAt).toISOString().slice(0, 10)})` };
  return { status: task.userMarkedDoneAt ? 'not_fixed' : 'pending', reasons: [`The last crawl still found errors on ${open} page${open > 1 ? 's' : ''}.`], metrics: [{ kind: 'pages_fixed', fixed, total: urls.length }], text: `${fixed} of ${urls.length} pages fixed` };
}

export async function verifyAuthorProfile(task, { db }) {
  const urls = (task.targets || []).map((t) => t.url).filter(Boolean);
  if (!urls.length) return { status: null, reasons: [], metrics: [], text: null };
  const lastAudit = await db.collection('audit_runs').find({ projectId: task.projectId, completedAt: { $ne: null } }).sort({ completedAt: -1 }).limit(1).project({ completedAt: 1 }).next();
  if (!lastAudit || new Date(lastAudit.completedAt) <= detectedAt(task)) {
    return task.userMarkedDoneAt ? { status: 'pending', reasons: ['Waiting for the next site crawl.'], metrics: [], text: null } : { status: null, reasons: [], metrics: [], text: null };
  }
  const rows = await db.collection('seo_page_issues').find({ projectId: task.projectId, status: 'open', issue_code: { $in: ['author_name_bio', 'author_photo'] }, page_url: { $in: variantsOf(urls) } }, { projection: { page_url: 1 } }).toArray();
  const open = new Set(rows.map((r) => urlKeyLoose(r.page_url))).size;
  const fixed = urls.length - Math.min(open, urls.length);
  const metrics = [{ kind: 'pages_fixed', fixed, total: urls.length }];
  if (!open) return { status: 'verified', reasons: [], metrics, text: `Author shown on ${urls.length} post${urls.length > 1 ? 's' : ''} (crawl ${new Date(lastAudit.completedAt).toISOString().slice(0, 10)})` };
  return { status: task.userMarkedDoneAt ? 'not_fixed' : 'pending', reasons: [`The last crawl still found missing author details on ${open} post${open > 1 ? 's' : ''}.`], metrics, text: `${fixed} of ${urls.length} posts fixed` };
}

/**
 * DIY-ALT-TEXT / DIY-HEADINGS / DIY-SCHEMA: a crawl newer than the task's evidence no longer reports the task's findings
 * (issue codes) on its pages, or for its images (alt text: matched by the image address the finding was raised for).
 */
async function verifyOpenFindings(task, { db, codes, unit }) {
  const images = (task.targets || []).filter((t) => t.kind === 'image' && t.url).map((t) => t.url);
  const pages = (task.targets || []).filter((t) => t.kind === 'page' && t.url).map((t) => t.url);
  const total = images.length || pages.length;
  if (!total) return { status: null, reasons: [], metrics: [], text: null };
  const lastAudit = await db.collection('audit_runs').find({ projectId: task.projectId, completedAt: { $ne: null } }).sort({ completedAt: -1 }).limit(1).project({ completedAt: 1 }).next();
  if (!lastAudit || new Date(lastAudit.completedAt) <= detectedAt(task)) {
    return task.userMarkedDoneAt ? { status: 'pending', reasons: ['Waiting for the next site crawl.'], metrics: [], text: null } : { status: null, reasons: [], metrics: [], text: null };
  }
  let open;
  if (images.length) {
    const rows = await db.collection('seo_page_issues').find(
      { projectId: task.projectId, status: 'open', issue_code: { $in: codes }, $or: [{ detected_value: { $in: images } }, { 'before_snapshot.src': { $in: images } }] },
      { projection: { detected_value: 1, 'before_snapshot.src': 1 } },
    ).toArray();
    open = new Set(rows.map((r) => r.before_snapshot?.src || r.detected_value)).size;
  } else {
    const rows = await db.collection('seo_page_issues').find({ projectId: task.projectId, status: 'open', issue_code: { $in: codes }, page_url: { $in: variantsOf(pages) } }, { projection: { page_url: 1 } }).toArray();
    open = new Set(rows.map((r) => urlKeyLoose(r.page_url))).size;
  }
  open = Math.min(open, total);
  const fixed = total - open;
  const noun = (k) => `${unit}${k === 1 ? '' : 's'}`;
  const metrics = [{ kind: images.length ? 'images_fixed' : 'pages_fixed', fixed, total }];
  const day = new Date(lastAudit.completedAt).toISOString().slice(0, 10);
  if (!open) return { status: 'verified', reasons: [], metrics, text: `Fixed on ${total} ${noun(total)} (crawl ${day})` };
  return { status: task.userMarkedDoneAt ? 'not_fixed' : 'pending', reasons: [`The last crawl still found the problem on ${open} ${noun(open)}.`], metrics, text: `${fixed} of ${total} ${noun(total)} fixed` };
}

export const verifyDiyAltText = (task, opts) => verifyOpenFindings(task, { ...opts, codes: ['images_missing_alt_text'], unit: 'image' });
export const verifyDiyHeadings = (task, opts) => verifyOpenFindings(task, { ...opts, codes: ['h1_missing', 'multiple_h1_tags', 'heading_hierarchy_skipped'], unit: 'page' });
export const verifyDiySchema = (task, opts) => verifyOpenFindings(task, { ...opts, codes: ['schema_markup', 'organization_schema', 'breadcrumblist_schema', 'logo_url_returns_200'], unit: 'page' });

const METHODS = {
  'AUTO-TITLE': ['crawl_value', verifyAutoFields],
  'AUTO-META': ['crawl_value', verifyAutoFields],
  'AUTO-CTR': ['crawl_value', verifyAutoFields],
  'AUTO-ALT': ['crawl_value', verifyAutoFields],
  'DIY-GBP-POST': ['gbp_posts', verifyGbpPost],
  'DIY-REVIEW-REPLY': ['gbp_reviews', verifyReviewReply],
  'DIY-RANK-DROP': ['rank_scan', verifyRankDrop],
  'DEV-BROKEN-LINKS': ['crawl_issue', verifyBrokenLinks],
  'DIY-AUTHOR-PROFILE': ['crawl_issue', verifyAuthorProfile],
  'DIY-ALT-TEXT': ['crawl_issue', verifyDiyAltText],
  'DIY-HEADINGS': ['crawl_issue', verifyDiyHeadings],
  'DIY-SCHEMA': ['crawl_issue', verifyDiySchema],
};

/** Runs the check for one task and returns the verification sub-document to store (or null when nothing to check). */
export async function verifyTask(task, { db = mongoose.connection.db, changes = [], plan = null, now = new Date() } = {}) {
  const m = METHODS[task.catalogId];
  if (!m) return null;
  const result = await m[1](task, { db, changes, plan, now });
  if (!result || !result.status) return null;
  return {
    method: m[0],
    status: result.status,
    checkedAt: now,
    reasons: (result.reasons || []).slice(0, 10),
    baseline: task.type === 'auto' ? { linkedKeywords: task.evidence?.values?.linkedKeywords || [] } : null,
    observed: result.perTarget ? { targets: result.perTarget.map((t) => ({ url: t.url, field: t.field, state: t.state })) } : null,
    outcome: { text: result.text, metrics: result.metrics || [] },
  };
}

export default { verifyTask };
