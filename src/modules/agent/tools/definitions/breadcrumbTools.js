/**
 * BreadcrumbList schema as ONE site-wide fix (Odito SEO Bridge 1.11.0). Not page by page: one preview of every page the
 * audit flagged, one proposal, one approval; every page is verified after the change, and the change is undone at once
 * if any page does not prove it (breadcrumbSchemaWriter, AUTO_ROLLBACK).
 *
 *   breadcrumb_fix_preview      read: the Bridge version, the live pages (existing BreadcrumbList? who printed it?) and the
 *                               exact trail Odito would output per page -> ready | already_present | conflict | update_plugin | …
 *   propose_breadcrumb_schema   propose: re-runs the same check server-side and, only when it is `ready`, stores ONE
 *                               proposal (the trails come from the Bridge, never from the model). Nothing is written.
 *
 * Which pages: the open "BreadcrumbList Schema Missing" findings of this project (the audit), capped at 50, or the URLs
 * the model names, which must be among those findings.
 */
import { refusal, ToolRefusal } from '../refusal.js';
import {
  BREADCRUMB_OUTPUT_ISSUE, MAX_BREADCRUMB_PAGES, fetchPagesHtml, planBreadcrumbOutput, trailText,
} from '../../../external_integration/schemaFix/breadcrumbOutput.js';

const S = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const norm = (u) => String(u || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const defaultBreadcrumbDeps = Object.freeze({
  async site(projectId) {
    const { defaultSiteContext } = await import('../../service/changeService.js');
    return defaultSiteContext(projectId);
  },
  async bridge() {
    return (await import('../../../external_integration/service/oditoSeoBridgeService.js')).default;
  },
  async affectedPages(projectId) {
    const { default: mongoose } = await import('mongoose');
    const db = mongoose.connection?.db;
    if (!db || !mongoose.isValidObjectId(projectId)) return [];
    const rows = await db.collection('seo_page_issues')
      .find({ projectId: new mongoose.Types.ObjectId(String(projectId)), status: 'open', $or: [{ rule_id: BREADCRUMB_OUTPUT_ISSUE }, { issue_code: BREADCRUMB_OUTPUT_ISSUE }] })
      .project({ page_url: 1 }).limit(400).toArray();
    return [...new Set(rows.map((r) => r.page_url).filter(Boolean))];
  },
  fetchPages: fetchPagesHtml,
  async changeService() {
    return (await import('../../service/changeService.js')).getChangeService();
  },
});

/** The whole check, server-side. Shared by both tools so a proposal is always built from a fresh preview. */
export async function previewBreadcrumbFix(ctx, { pageUrls = null } = {}, d = defaultBreadcrumbDeps) {
  const flagged = await d.affectedPages(ctx.projectId);
  let urls = flagged;
  if (Array.isArray(pageUrls) && pageUrls.length) {
    const known = new Map(flagged.map((u) => [norm(u), u]));
    const unknown = pageUrls.filter((u) => !known.has(norm(u)));
    if (unknown.length) throw refusal('TARGET_NOT_FOUND', 'Only pages with an open "BreadcrumbList Schema Missing" finding can be checked here.', { field: 'pageUrls' });
    urls = pageUrls.map((u) => known.get(norm(u)));
  }
  urls = urls.slice(0, MAX_BREADCRUMB_PAGES);
  if (!urls.length) return { status: 'no_findings', message: 'This project has no open "BreadcrumbList Schema Missing" finding, so there is nothing to fix.', pages: [], counts: {} };

  let site;
  try { site = await d.site(ctx.projectId); } catch (error) {
    if (error instanceof ToolRefusal) throw error;
    return { status: 'not_connected', message: 'WordPress is not connected for this project, so Odito cannot add breadcrumbs. Connect it in Settings → WordPress, or add the trail by hand.', pages: [], counts: {} };
  }
  const plan0 = planBreadcrumbOutput({ bridge: site.bridge, state: null, preview: [], live: [] });
  if (plan0.status === 'update_plugin') return plan0;

  const bridge = await d.bridge();
  let preview;
  try {
    preview = await bridge.previewBreadcrumbOutput(site.connection, urls);
  } catch {
    throw refusal('UPSTREAM_ERROR', 'The Odito plugin did not answer the breadcrumb preview. Try again in a minute.', { retryable: true });
  }
  const live = await d.fetchPages(urls, site.connection.site_url);
  const plan = planBreadcrumbOutput({ bridge: site.bridge, state: preview, preview: preview?.pages || [], live });
  return { ...plan, siteUrl: site.connection.site_url };
}

/** The model's view: one level deep, trails as "Home › Blog › Post". */
function view(plan) {
  return {
    status: plan.status,
    scope: 'site',
    message: plan.message || null,
    choice: plan.choice || null,
    provider: plan.provider || null,
    required_bridge: plan.required_bridge || null,
    installed_bridge: plan.installed_bridge || null,
    pages: clip((plan.pages || []).map((p) => `${p.url}: ${p.status}${p.trail?.length ? ` (${trailText(p.trail)})` : ''}${p.reason && p.status !== 'will_add' ? ` - ${p.reason}` : ''}`).join(' | '), 6000),
    counts: Object.entries(plan.counts || {}).map(([k, v]) => `${v} ${k}`).join(', '),
    pages_to_fix: (plan.counts || {}).will_add || 0,
  };
}

const VIEW_FIELDS = ['status', 'scope', 'message', 'choice', 'provider', 'required_bridge', 'installed_bridge', 'pages', 'counts', 'pages_to_fix'];

export function createBreadcrumbTools(overrides = {}) {
  const d = { ...defaultBreadcrumbDeps, ...overrides };

  const preview = {
    name: 'breadcrumb_fix_preview',
    description: 'Checks the site-wide BreadcrumbList fix for every page with an open "BreadcrumbList Schema Missing" finding: whether the Odito plugin on the site is recent enough, whether each live page already has a BreadcrumbList (and who prints it), and the exact trail Odito would add. Read only. status: ready (call propose_breadcrumb_schema once), already_present, conflict, already_on, update_plugin, not_connected, nothing_to_do, no_findings. This is ONE site-wide fix: never go page by page.',
    kind: 'read',
    risk: 'low',
    requires: [],
    inputSchema: obj({ pageUrls: { type: 'array', maxItems: MAX_BREADCRUMB_PAGES, items: S(2048) } }),
    outputFields: VIEW_FIELDS,
    siteTextFields: ['pages', 'message'],
    maxResultChars: 8_000,
    async handler(ctx, input) {
      return view(await previewBreadcrumbFix(ctx, { pageUrls: input.pageUrls }, d));
    },
  };

  const propose = {
    name: 'propose_breadcrumb_schema',
    description: 'Proposes turning on Odito\'s site-wide BreadcrumbList for the pages breadcrumb_fix_preview found ready: ONE proposal for the whole site, with the previewed trail of every page. Re-checks first and refuses unless the check is "ready". It does NOT change the site: the owner approves it in Odito; then every page is verified and the switch is turned back off if any page fails.',
    kind: 'propose',
    risk: 'medium',
    requires: ['bridge'],
    inputSchema: obj({ reason: S(500, { minLength: 10, description: 'Why this helps, for the person who approves it (10-500 characters).' }) }, ['reason']),
    outputFields: ['changeId', 'status', 'created', 'scope', 'pages_to_fix', 'pages', 'expiresAt'],
    siteTextFields: ['pages'],
    maxResultChars: 8_000,
    async handler(ctx, input) {
      const plan = await previewBreadcrumbFix(ctx, {}, d);
      if (plan.status !== 'ready') throw refusal('NOT_APPLICABLE', clip(plan.message || `The breadcrumb check is ${plan.status}, so nothing can be proposed.`, 300));
      const pages = plan.pages.filter((p) => p.status === 'will_add').map((p) => ({ url: p.url, postId: p.postId ?? null, trail: p.trail }));
      const svc = await d.changeService();
      let out;
      try {
        out = await svc.propose({ projectId: ctx.projectId, tool: 'breadcrumb_schema', target: { scope: 'site' }, after: { enabled: true, pages }, reason: input.reason, runId: ctx.runId ?? null, proposedBy: { kind: 'agent', model: null, runId: ctx.runId ?? null } });
      } catch (error) {
        if (error?.name === 'ChangeError' && error.statusCode >= 500) throw refusal('UPSTREAM_ERROR', undefined, { retryable: true });
        throw error;
      }
      const { change, created } = out;
      return {
        changeId: String(change._id), status: change.status, created, scope: 'site', pages_to_fix: pages.length,
        pages: clip(pages.map((p) => `${p.url} (${trailText(p.trail)})`).join(' | '), 6000),
        expiresAt: change.expiresAt ? new Date(change.expiresAt).toISOString() : null,
      };
    },
  };

  return Object.freeze([preview, propose]);
}

export default createBreadcrumbTools;
