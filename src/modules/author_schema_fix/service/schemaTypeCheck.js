/**
 * "Schema type doesn't match page" for all pages at once (the AI Agent's card): the pages the audit flagged AND every other
 * crawled page, because the audit's stored page type misses some.
 *
 *   startCheck    reads every page LIVE and decides what it is (python shared/page_schema_type.py) and what has
 *                 to change (rules/pageType.js). Read-only; works without a plugin connection.
 *   retryCheck    reads the pages that could not be checked once more, in the same check ("Try again").
 *   startPreviews makes the normal fix plan (fixPlanService) for the chosen pages, limited to this one issue.
 *   startApply    records the owner's approval of the exact version shown (approvePlan), then applies each page
 *                 (applyPlan re-reads the live page and refuses when its schema changed). One failing page never stops the rest.
 *   describeCheck the card's view: per page the check, the plan and the result. Undo is the existing per-task rollback.
 *
 * No second generator and no second way to publish: plans, approval, writes, verification and undo are fixPlanService's.
 */
import mongoose from 'mongoose';
import SchemaTypeCheck, { CHECK_JOB_STALE_MS } from '../model/SchemaTypeCheck.js';
import fixPlanService, { FixPlanError, jobErrorOf } from './fixPlanService.js';
import { ensureFixTask, resolveTarget, startTaskPreview } from './fixTasks.js';
import { getSiteState, siteBlock } from './eligibility.js';
import { fetchPageStructure, PageStructureError } from '../collector/pageStructureClient.js';
import { planSchemaType, supportsServiceNode, pageNodeOf, EDITABLE_PAGE_TYPES, SERVICE_UPDATE_TEXT } from '../rules/pageType.js';
import { cleanServiceName } from '../rules/serviceNode.js';
import { pasteSchemaOf, pasteStepsOf } from '../rules/pasteSchema.js';
import { referencedIds } from '../rules/factsHelpers.js';
import { typesOf } from '../../schema-evidence/schemaGraph.js';
import { pageUrlKey } from '../../../utils/siteHost.js';
import { recheckAfterAuthorFix } from '../../external_integration/service/pluginFixRecheck.js';

export const ISSUE_CODE = 'invalid_schema_type';
/** The card's way back from an edited page type to what Odito recommends (WebPage + Service on a service page). */
export const RECOMMENDED = 'recommended';
export const MAX_CHECK_PAGES = 200;
const CHECK_CONCURRENCY = 3;
const SITE_CONCURRENCY = 2; // plan reads go through the customer's WordPress

const SOURCE_LABELS = { rank_math: 'Rank Math', yoast: 'Yoast', aioseo: 'All in One SEO', odito: 'Odito', other: 'Theme or other plugin', microdata: 'Theme (microdata)' };
const READ_FAILED = 'Odito could not read this page. Check that it loads, then try again.';

/** The page-type service itself failed (not this page): the card says it once, with "Try again". */
const SERVICE_CODES = new Set(['WORKER_UNAVAILABLE', 'ANALYZER_OUTDATED']);
export const SERVICE_MESSAGE = 'Odito can\'t check page types right now. Nothing was changed on your website. Try again in a few minutes.';
/** `analyzer_outdated` = checks saved before a missing page type counted as a failure. */
const isBlocked = (p) => (p.state === 'failed' && SERVICE_CODES.has(p.error?.code)) || (p.state === 'checked' && p.check?.code === 'analyzer_outdated');

const oid = (v) => new mongoose.Types.ObjectId(String(v));

const withDeps = (deps = {}) => ({
  Check: SchemaTypeCheck,
  plans: fixPlanService,
  siteState: getSiteState,
  fetchPage: fetchPageStructure,
  ensureTask: ensureFixTask,
  resolveTarget,
  startPreview: startTaskPreview,
  recheck: recheckAfterAuthorFix,
  affectedUrls,
  crawledUrls,
  now: () => new Date(),
  log: console,
  ...deps,
});

/** Every page with this issue open in the audit (as the crawler spelled it), not only the ones a list shows. */
export async function affectedUrls(projectId) {
  const urls = await mongoose.connection.db.collection('seo_page_issues')
    .distinct('page_url', { projectId: { $in: [oid(projectId), String(projectId)] }, issue_code: ISSUE_CODE, status: 'open' });
  return urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)).sort();
}

/** Every other page of the latest crawl data that loaded, so a page the audit missed is checked too. */
export async function crawledUrls(projectId) {
  const urls = await mongoose.connection.db.collection('seo_page_data')
    .distinct('url', { projectId: { $in: [oid(projectId), String(projectId)] }, http_status_code: 200 });
  return urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)).sort();
}

/** Runs fn over items, `limit` at a time. fn must not throw. */
async function pool(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift()); // eslint-disable-line no-await-in-loop
  }));
}

const setPage = (d, id, url, patch) => d.Check.updateOne(
  { _id: id, 'pages.url': url },
  { $set: { ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [`pages.$.${k}`, v])), 'job.beatAt': d.now() } },
);
const step = (d, id) => d.Check.updateOne({ _id: id }, { $inc: { 'job.done': 1 }, $set: { 'job.beatAt': d.now() } });
const finish = (d, id) => d.Check.updateOne({ _id: id }, { $set: { 'job.state': 'done' } });
const jobRunning = (check, now) => check?.job?.state === 'running' && now - new Date(check.job.beatAt || 0).getTime() < CHECK_JOB_STALE_MS;

/** Takes the check's one job slot (a second click while one runs is refused). */
async function claim(d, { checkId, projectId }, kind, total) {
  const stale = new Date(d.now().getTime() - CHECK_JOB_STALE_MS);
  const claimed = await d.Check.findOneAndUpdate(
    { _id: checkId, projectId, $or: [{ 'job.state': { $ne: 'running' } }, { 'job.beatAt': { $lt: stale } }] },
    { $set: { job: { kind, state: 'running', total, done: 0, beatAt: d.now() } } },
    { returnDocument: 'after' },
  );
  if (!claimed) throw new FixPlanError('CHECK_BUSY', 'Odito is still working on these pages. Wait for it to finish, then try again.');
  return claimed;
}

/** Ready schema + steps for a page that needs a change (whether or not the plugin can make it). */
function pasteOf({ rendered, graph, pageType, source, needed }) {
  if (!needed) return { jsonLd: null, pasteSteps: [] };
  const jsonLd = pasteSchemaOf({ graph, pageNode: pageNodeOf(graph), pageType, url: rendered?.url, title: rendered?.title, h1: rendered?.h1, service: rendered?.service || null });
  return { jsonLd, pasteSteps: jsonLd ? pasteStepsOf({ wrong: pageType?.wrong_types || [], source, archive: ['blog_index', 'shop_page'].includes(pageType?.manual_reason) }) : [] };
}

/** One live page -> what the card shows. `check` holds types and fixed wording only, never page text (the agent reads it too). */
export function checkOf(rendered) {
  const graph = Array.isArray(rendered?.graph) ? rendered.graph : [];
  const sources = Array.isArray(rendered?.schema_sources) ? rendered.schema_sources : [];
  const pageType = rendered?.page_type || null;
  const plan = planSchemaType({ graph, pageType, sources, service: rendered?.service || null });
  const wrong = pageType?.wrong_types || [];
  const source = sources.find((s) => (s.types || []).some((t) => wrong.includes(t)))?.source || sources.find((s) => plan.currentTypes.some((t) => (s.types || []).includes(t)))?.source || null;
  return {
    check: {
      pageType: pageType?.type || null,
      label: pageType?.label || 'Unknown',
      currentTypes: plan.currentTypes,
      recommended: plan.recommended,
      reason: pageType?.reason || plan.reason,
      confidence: pageType?.confidence || null,
      needsReview: Boolean(pageType?.needs_review),
      source: SOURCE_LABELS[source] || null,
      keeps: [...new Set(graph.flatMap(typesOf))].filter((t) => !wrong.includes(t) && !plan.currentTypes.includes(t)).slice(0, 20),
      verdict: plan.verdict,
      code: plan.code,
      note: plan.verdict === 'fix' ? plan.partial : plan.reason,
      addsService: plan.verdict === 'needs_answer' || plan.ops.some((o) => o.op === 'jsonld.service_node'), // needs a recent plugin
    },
    serviceHint: plan.verdict === 'needs_answer' ? cleanServiceName(rendered?.service?.name) : null,
    ...pasteOf({ rendered, graph, pageType, source, needed: plan.verdict !== 'correct' }),
  };
}

/** -> { check, run }: the stored check; run() reads the pages and never throws. */
export async function startCheck({ projectId, userId = null, pageUrls = null }, deps = {}) {
  const d = withDeps(deps);
  const [flagged, crawled] = await Promise.all([d.affectedUrls(projectId), d.crawledUrls(projectId)]);
  const known = new Set(flagged.map(pageUrlKey));
  const all = [...flagged, ...crawled.filter((u) => !known.has(pageUrlKey(u)))]; // flagged pages first: the cap never drops them
  const wanted = Array.isArray(pageUrls) && pageUrls.length ? new Set(pageUrls) : null;
  const urls = (wanted ? all.filter((u) => wanted.has(u)) : all).slice(0, MAX_CHECK_PAGES);
  if (!urls.length) throw new FixPlanError('ISSUE_NOT_OPEN', 'This issue is not open on any page in the latest audit.', 404);
  const check = await d.Check.create({
    projectId, userId, pages: urls.map((url) => ({ url })),
    job: { kind: 'check', state: 'running', total: urls.length, done: 0, beatAt: d.now() },
  });
  return { check, run: () => runCheck(check._id, urls, d) };
}

async function runCheck(id, urls, d) {
  await pool(urls, CHECK_CONCURRENCY, async (url) => {
    try {
      await setPage(d, id, url, { state: 'checking' });
      const rendered = await d.fetchPage({ url, bypassCache: true });
      if (!rendered?.page_type) throw new PageStructureError('ANALYZER_OUTDATED', 'The Python worker answered without page_type: it runs a version older than the backend. Deploy and restart it.');
      const { check, jsonLd, pasteSteps, serviceHint } = checkOf({ url, ...rendered });
      await setPage(d, id, url, { state: 'checked', check, jsonLd, pasteSteps, serviceHint, error: null });
    } catch (error) {
      const service = SERVICE_CODES.has(error?.code);
      if (service) d.log.error(`[SCHEMA-TYPE] page-type service failed | checkId=${id} | code=${error.code} | ${error.message}`);
      else d.log.warn(`[SCHEMA-TYPE] check failed | checkId=${id} | code=${error?.code || 'INTERNAL'}`);
      const message = service ? SERVICE_MESSAGE : READ_FAILED;
      await setPage(d, id, url, { state: 'failed', error: { code: String(error?.code || 'READ_FAILED'), message } }).catch(() => {});
    } finally { await step(d, id).catch(() => {}); }
  });
  await finish(d, id).catch(() => {});
}

/** "Try again": reads only the pages that could not be checked, in the same check, so a reload shows the new result. */
export async function retryCheck({ checkId, projectId }, deps = {}) {
  const d = withDeps(deps);
  const failed = (p) => p.state === 'failed' || isBlocked(p) || ['pending', 'checking'].includes(p.state);
  const urls = (await loadCheck({ checkId, projectId }, deps)).pages.filter(failed).map((p) => p.url);
  if (!urls.length) throw new FixPlanError('NOTHING_TO_RETRY', 'Every page is already checked.');
  await claim(d, { checkId, projectId }, 'check', urls.length); // refuses while a job runs, so "checking" above means interrupted
  for (const url of urls) await setPage(d, checkId, url, { state: 'pending', error: null, check: null, jsonLd: null, pasteSteps: [], serviceHint: null }); // eslint-disable-line no-await-in-loop
  return { run: () => runCheck(checkId, urls, d) };
}

export async function loadCheck({ checkId, projectId }, deps = {}) {
  const d = withDeps(deps);
  const check = mongoose.Types.ObjectId.isValid(String(checkId)) ? await d.Check.findOne({ _id: checkId, projectId }).lean() : null;
  if (!check) throw new FixPlanError('CHECK_NOT_FOUND', 'This check was not found. Start it again from the On-Page list.', 404);
  return check;
}

/** Can Odito prepare this page: it is fixable, or it only needed the owner's service name or OK and has it. */
const isFixable = (p, name = p.serviceName, confirmed = p.confirmed) => p.state === 'checked'
  && (p.check?.verdict === 'fix' || (p.check?.verdict === 'needs_answer' && Boolean(name)) || (p.check?.verdict === 'needs_review' && Boolean(confirmed)));

/** Refuses unless the plugin can apply fixes now; the code says which of the separate states it is. */
async function requireSite(projectId, d) {
  const site = await d.siteState(projectId, { refresh: true });
  const block = siteBlock(site);
  if (block) throw new FixPlanError(block.code, block.message);
  return site;
}

/**
 * Builds the before/after for the chosen pages (all fixable ones when `urls` is null). `types` = the owner's edits
 * ({ [url]: page type }), `services` = the owner's answer to "which service is this?" ({ [url]: name }). A page that needs review is prepared only when the
 * owner names it (never with "all"); manual and already correct pages are refused, whatever the client sends.
 */
export async function startPreviews({ checkId, projectId, userId, urls = null, types = {}, services = {} }, deps = {}) {
  const d = withDeps(deps);
  const check = await loadCheck({ checkId, projectId }, deps);
  const names = {};
  for (const [url, value] of Object.entries(services || {})) {
    const page = check.pages.find((p) => p.url === url);
    if (page?.check?.verdict !== 'needs_answer') throw new FixPlanError('INVALID_INPUT', 'Odito did not ask for a service name on this page.', 400);
    names[url] = cleanServiceName(value);
    if (!names[url]) throw new FixPlanError('INVALID_SERVICE_NAME', 'Enter the name of the service in plain words, up to 90 characters, without prices or links.', 400);
  }
  const typeOf = (p) => (types?.[p.url] === RECOMMENDED ? null : types?.[p.url] ?? p.chosenType ?? null);
  const nameOf = (p) => names[p.url] ?? p.serviceName ?? null;
  const wanted = Array.isArray(urls) ? new Set(urls) : null;
  const fixable = check.pages.filter((p) => isFixable(p, nameOf(p), Boolean(wanted?.has(p.url))));
  let chosen = wanted ? fixable.filter((p) => wanted.has(p.url)) : fixable;
  if (!chosen.length || (wanted && chosen.length !== wanted.size)) throw new FixPlanError('PAGE_NOT_FIXABLE', 'Odito can only fix the pages it marked as ready to fix.', 422);
  for (const [url, t] of Object.entries(types || {})) {
    if ((t !== RECOMMENDED && !EDITABLE_PAGE_TYPES.includes(t)) || !chosen.some((p) => p.url === url)) throw new FixPlanError('INVALID_TYPE', `Choose one of: ${EDITABLE_PAGE_TYPES.join(', ')}.`, 400);
  }
  const site = await requireSite(projectId, d);
  // Service pages need a newer plugin than the other pages: with an older one they are left out, never half applied.
  const updateFirst = chosen.filter((p) => needsUpdate(p, site, typeOf(p)));
  if (updateFirst.length && (wanted || updateFirst.length === chosen.length)) throw new FixPlanError('BRIDGE_UPDATE_REQUIRED', SERVICE_UPDATE_TEXT);
  chosen = chosen.filter((p) => !updateFirst.includes(p));
  await claim(d, { checkId, projectId }, 'preview', chosen.length);
  for (const p of chosen) await setPage(d, checkId, p.url, { fixState: 'queued', fixError: null, recheck: null, chosenType: typeOf(p), serviceName: nameOf(p), confirmed: p.check.verdict === 'needs_review' }); // eslint-disable-line no-await-in-loop
  const run = async () => {
    await pool(chosen, SITE_CONCURRENCY, async (p) => {
      let fixError = null;
      try {
        const task = await d.ensureTask({ projectId, issueCode: ISSUE_CODE, pageUrl: p.url, userId });
        await setPage(d, checkId, p.url, { fixState: 'previewing', taskId: task._id });
        const { run: runPlan } = await d.startPreview(task, { userId, onlyIssue: ISSUE_CODE, chosenType: typeOf(p), serviceName: nameOf(p), confirmed: p.check.verdict === 'needs_review' });
        await runPlan();
      } catch (error) { fixError = pageError(error, 'preview', checkId, d); }
      await setPage(d, checkId, p.url, { fixState: null, fixError }).catch(() => {});
      await step(d, checkId).catch(() => {});
    });
    await finish(d, checkId).catch(() => {});
  };
  return { run };
}

/** A page whose fix adds a Service item, on a site whose plugin cannot add one yet. Choosing a plain page type avoids it. */
const needsUpdate = (p, site, type = p.chosenType) => Boolean(p.check?.addsService) && !type && site?.state === 'ready' && !supportsServiceNode(site.bridgeVersion);

function pageError(error, what, checkId, d) {
  const known = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code);
  d.log.warn(`[SCHEMA-TYPE] ${what} failed | checkId=${checkId} | code=${known ? error.code : 'INTERNAL'}`);
  const safe = error?.name === 'PageStructureError' || !known ? jobErrorOf(error) : { code: error.code, message: String(error.message || '').slice(0, 300) };
  return { code: safe.code, message: safe.message };
}

/**
 * Applies the pages the owner approved. `pages` = [{ url, planId, fingerprint }]: the exact versions on screen. Each
 * approval is recorded on its plan BEFORE anything is written; a version that is not the current one is refused.
 */
export async function startApply({ checkId, projectId, userId, pages }, deps = {}) {
  const d = withDeps(deps);
  const check = await loadCheck({ checkId, projectId }, deps);
  const byUrl = new Map(check.pages.map((p) => [p.url, p]));
  const seen = new Set();
  for (const a of pages || []) {
    const p = byUrl.get(a?.url);
    if (!p?.taskId || !isFixable(p) || seen.has(a.url)) throw new FixPlanError('PAGE_NOT_FIXABLE', 'Odito can only apply pages that have a preview.', 422);
    seen.add(a.url);
  }
  if (!seen.size) throw new FixPlanError('NOTHING_TO_APPLY', 'Choose at least one page.', 422);
  await requireSite(projectId, d);
  await claim(d, { checkId, projectId }, 'apply', pages.length);

  // Approvals first, all of them: each is bound to the version the owner saw.
  const approved = [];
  for (const a of pages) {
    const p = byUrl.get(a.url);
    try {
      await d.plans.approvePlan({ planId: a.planId, projectId, taskId: p.taskId, userId, fingerprint: a.fingerprint }); // eslint-disable-line no-await-in-loop
      approved.push({ ...a, taskId: p.taskId });
      await setPage(d, checkId, a.url, { fixState: 'applying', fixError: null, recheck: null }); // eslint-disable-line no-await-in-loop
    } catch (error) {
      await setPage(d, checkId, a.url, { fixState: null, fixError: pageError(error, 'approve', checkId, d) }); // eslint-disable-line no-await-in-loop
      await step(d, checkId); // eslint-disable-line no-await-in-loop
    }
  }
  const run = async () => {
    // one page at a time: writes and cache clearing on one WordPress site
    await pool(approved, 1, async (a) => {
      let patch = { fixState: null, fixError: null };
      try {
        const connection = await d.resolveTarget({ projectId, pageUrl: a.url });
        const result = await d.plans.applyPlan({ planId: a.planId, projectId, taskId: a.taskId, connection, userId });
        patch.recheck = await d.recheck({ projectId, taskId: a.taskId, pageUrl: a.url, pageStatus: result.plan?.pageStatus });
      } catch (error) { patch = { fixState: null, fixError: pageError(error, 'apply', checkId, d) }; }
      await setPage(d, checkId, a.url, patch).catch(() => {});
      await step(d, checkId).catch(() => {});
    });
    await finish(d, checkId).catch(() => {});
  };
  return { run };
}

/** fixed | undone | failed | ready | changed | null (nothing to report yet), from the page's own plan. */
export function outcomeOf(page, plan) {
  if (page.fixState) return null;
  if (page.fixError) return 'failed';
  switch (plan?.pageStatus) {
    case 'applied_verified': return 'fixed';
    case 'rolled_back': return (plan.results || []).some((r) => r.autoRolledBack) ? 'failed' : 'undone';
    case 'failed': case 'needs_review': return 'failed';
    case 'ready': return (plan.approval?.reasons || []).includes('plan_changed') ? 'changed' : 'ready';
    case 'no_changes': case 'manual': return 'skipped';
    default: return null;
  }
}

/**
 * Rank Math prints the author's Person only while something on the page points at it (its own remove_person_entity), so it
 * disappears together with the Article. Odito does not remove it, but the owner approves what the page will really show.
 */
export function sideEffectOf(plan) {
  if (plan?.seoPlugin !== 'rank_math' || !plan.schema) return null;
  const [was, now] = [referencedIds(plan.schema.before), referencedIds(plan.schema.after)];
  return plan.schema.after.some((n) => typesOf(n).includes('Person') && was.has(n['@id']) && !now.has(n['@id']))
    ? 'Rank Math also stops printing the author item (Person) here, because only the article used it. Undo brings both back.' : null;
}

export async function describeCheck(check, { refreshSite = false } = {}, deps = {}) {
  const d = withDeps(deps);
  const now = d.now().getTime();
  const taskIds = check.pages.map((p) => p.taskId).filter(Boolean);
  const [site, plans] = await Promise.all([
    d.siteState(check.projectId, { refresh: refreshSite }),
    taskIds.length ? d.plans.latestPlans({ projectId: check.projectId, taskIds }) : new Map(),
  ]);
  const block = siteBlock(site);
  const running = jobRunning(check, now);
  const pages = check.pages.map((p) => {
    const found = p.taskId ? plans.get(String(p.taskId)) : null;
    // a plan from before this check (an earlier chat about the same page) is not this check's
    const plan = found && new Date(found.createdAt) >= new Date(check.createdAt) ? found : null;
    const live = running ? p : { ...p, fixState: null, state: ['pending', 'checking'].includes(p.state) ? 'failed' : p.state };
    const message = (plan?.results || []).map((r) => r.message).find(Boolean) || plan?.pageStatusReason || null;
    return {
      url: p.url, state: live.state, blocked: !running && isBlocked(p), error: p.error || (live.state === 'failed' ? { code: 'INTERRUPTED', message: 'This check was interrupted. Start it again.' } : null),
      check: p.check || null,
      paste: p.jsonLd && outcomeOf(live, plan) !== 'fixed' ? { code: p.jsonLd, steps: p.pasteSteps || [] } : null,
      taskId: p.taskId ? String(p.taskId) : null,
      chosenType: p.chosenType || null,
      needsUpdate: needsUpdate(p, site),
      question: p.check?.verdict === 'needs_answer' ? { heading: p.serviceHint || null, answer: p.serviceName || null } : null,
      fixState: live.fixState || null,
      fixError: p.fixError || null,
      recheck: p.recheck || null,
      outcome: outcomeOf(live, plan),
      message,
      plan: plan ? {
        id: plan.id, fingerprint: plan.fingerprint, pageStatus: plan.pageStatus, changed: (plan.approval?.reasons || []).includes('plan_changed'),
        nodes: plan.schema?.byIssue?.[ISSUE_CODE] || [],
        sideEffect: sideEffectOf(plan),
        canUndo: ['applied_verified', 'needs_review'].includes(plan.pageStatus),
      } : null,
    };
  });
  return {
    id: String(check._id), issueCode: ISSUE_CODE, createdAt: check.createdAt,
    site: { state: site.state, ready: !block, title: block?.title || null, message: block?.message || null, action: block?.action || null },
    job: { kind: check.job?.kind || null, running, done: check.job?.done || 0, total: check.job?.total || 0 },
    editableTypes: EDITABLE_PAGE_TYPES,
    problem: pages.some((p) => p.blocked) ? { message: SERVICE_MESSAGE, pages: pages.filter((p) => p.blocked).length } : null,
    update: pages.some((p) => p.needsUpdate) ? { message: SERVICE_UPDATE_TEXT, pages: pages.filter((p) => p.needsUpdate).length } : null,
    pages,
  };
}

export default { crawledUrls, startCheck, retryCheck, startPreviews, startApply, loadCheck, describeCheck, checkOf, affectedUrls, outcomeOf };
