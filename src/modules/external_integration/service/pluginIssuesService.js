import mongoose from 'mongoose';
import SeoProject from '../../app_user/model/SeoProject.js';
import WordPressConnection from '../model/WordPressConnection.js';
import { getOnPageIssues, resolveIssueTitle } from '../../../services/issues/onPageIssuesService.js';
import { resolveIssueDifficulty, resolveIssueRecommendation } from '../../../config/issueMetadata.js';
import { normalizeSiteHost, pageUrlKey, pageUrlVariants } from '../../../utils/siteHost.js';
import { capabilitiesForProject } from '../../agent/service/capabilityConditions.js';
import { allowedSiteHosts } from './wordPressPluginService.js';

/**
 * On-Page issues for the WordPress plugin (GET /api/wordpress/plugin/issues). The project ALWAYS comes from the
 * authenticated plugin installation, never from the request.
 *
 * The response is consumed by PHP, so it is small, stable and explicitly whitelisted: no dedup_key, seo_jobId, data_path,
 * before_snapshot, detected/expected values or raw context ever leave this file. Text that came from crawled pages
 * (messages, titles) is sent as plain text: tags and control characters removed, length capped.
 *
 * Scope matches the dashboard's On-Page screen: Accessibility issues are excluded in both modes.
 */

export const SEVERITIES = Object.freeze(['high', 'medium', 'low', 'info']);
// "reopened" is never stored today (the worker sets a reopened issue back to "open"), kept in case that changes.
export const OPEN_STATUSES = Object.freeze(['open', 'reopened']);
export const MAX_PAGE_URLS = 20;
const MAX_TEXT = 500;
const MAX_TITLE = 200;
const MAX_PAGE_DOCS = 1000;
const SEVERITY_RANK = { high: 3, medium: 2, low: 1, info: 0 };

export const URL_NOT_IN_PROJECT = 'URL_NOT_IN_PROJECT';
export const PROJECT_NOT_FOUND = 'PROJECT_NOT_FOUND';

export class PluginIssuesError extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = 'PluginIssuesError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** Data access, swappable in tests (no database there). */
export const issuesDeps = {
  loadProject: (projectId) => SeoProject.findById(projectId).select('project_name main_url last_scraped_at').lean(),
  loadConnection: (projectId) => WordPressConnection.findOne({ project_id: projectId }).select('site_url').lean(),
  getOnPageIssues: (projectId) => getOnPageIssues(projectId),
  /** Issue codes the AI agent can fix on this project's site (the capability registry plus the stored site conditions). */
  fixableCodes: async (projectId) => new Set((await capabilitiesForProject(projectId))
    .filter((c) => c.platforms.includes('wordpress') && c.site?.fixable !== false).flatMap((c) => c.issueCodes)),
  issuesCollection: () => mongoose.connection.db.collection('seo_page_issues'),
};

/** Crawled text -> plain text: no tags, no control / zero-width / bidi-override characters, collapsed spaces, capped. */
export function plainText(value, max = MAX_TEXT) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

const severityOf = (value) => (typeof value === 'string' && SEVERITIES.includes(value.toLowerCase()) ? value.toLowerCase() : 'info');

function countBySeverity(issues) {
  const counts = { high: 0, medium: 0, low: 0, info: 0, total: 0 };
  for (const issue of issues) {
    counts[issue.severity] += 1;
    counts.total += 1;
  }
  return counts;
}

const bySeverityThen = (key) => (a, b) => (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]) || ((b[key] || 0) - (a[key] || 0));

// ── site-wide ────────────────────────────────────────────────────────────────────────────

export async function siteIssues(projectId) {
  const data = await issuesDeps.getOnPageIssues(String(projectId));
  return (data?.issues || [])
    .filter((i) => i.category !== 'Accessibility') // already excluded by the query; kept so the scope is explicit here too
    .map((i) => ({
      issue_code: String(i.issue_code),
      title: plainText(i.title, MAX_TITLE) || String(i.issue_code),
      severity: severityOf(i.severity),
      category: plainText(i.category, 100),
      page_count: Number(i.pages_affected) || 0,
      difficulty: i.difficulty || resolveIssueDifficulty({ issue_code: i.issue_code, severity: i.severity }),
      recommendation: plainText(resolveIssueRecommendation(i.issue_code)),
      page_urls: (Array.isArray(i.page_urls) ? i.page_urls : []).filter((u) => typeof u === 'string').slice(0, MAX_PAGE_URLS),
    }))
    .sort(bySeverityThen('page_count'));
}

// ── one page ─────────────────────────────────────────────────────────────────────────────

export async function pageIssues(projectId, url) {
  const key = pageUrlKey(url);
  const docs = await issuesDeps.issuesCollection()
    .find(
      {
        projectId: new mongoose.Types.ObjectId(String(projectId)),
        page_url: { $in: pageUrlVariants(url) },
        status: { $in: [...OPEN_STATUSES] },
        category: { $ne: 'Accessibility' },
      },
      { projection: { _id: 0, page_url: 1, issue_code: 1, severity: 1, category: 1, issue_message: 1, data_path: 1, recommendation: 1 } },
    )
    .limit(MAX_PAGE_DOCS)
    .toArray();

  // Same grouping as the site-wide view: per-element findings (one document per image, data_path "images.<src>.alt") are
  // occurrences of ONE issue; other data_paths are genuinely different findings under one rule. data_path is used only
  // for grouping and the title, never returned.
  const groups = new Map();
  let matchedUrl = null;
  for (const doc of docs) {
    if (pageUrlKey(doc.page_url) !== key) continue;
    matchedUrl = matchedUrl || doc.page_url;
    const groupPath = typeof doc.data_path === 'string' && !doc.data_path.startsWith('images.') ? doc.data_path : null;
    const groupKey = `${doc.issue_code}|${groupPath ?? ''}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.occurrences += 1;
      if (SEVERITY_RANK[severityOf(doc.severity)] > SEVERITY_RANK[existing.severity]) existing.severity = severityOf(doc.severity);
      continue;
    }
    groups.set(groupKey, {
      issue_code: String(doc.issue_code),
      title: plainText(resolveIssueTitle(doc.issue_code, groupPath, doc.issue_message), MAX_TITLE) || String(doc.issue_code),
      severity: severityOf(doc.severity),
      category: plainText(doc.category, 100),
      message: plainText(doc.issue_message),
      difficulty: resolveIssueDifficulty({ issue_code: doc.issue_code, severity: doc.severity }),
      recommendation: plainText(typeof doc.recommendation === 'string' ? doc.recommendation : null) || plainText(resolveIssueRecommendation(doc.issue_code)),
      occurrences: 1,
    });
  }
  return { issues: [...groups.values()].sort(bySeverityThen('occurrences')), matchedUrl };
}

// ── entry point ──────────────────────────────────────────────────────────────────────────

/**
 * @param {{ project_id: any }} installation the authenticated plugin installation (req.pluginInstallation)
 * @param {{ url?: string, severity?: string }} query already validated
 */
async function getIssuesForInstallation(installation, { url, severity } = {}) {
  const projectId = installation.project_id;
  const project = await issuesDeps.loadProject(projectId);
  if (!project) throw new PluginIssuesError(PROJECT_NOT_FOUND, 'The Odito project for this site no longer exists.', 404);

  let page = null;
  let issues;
  if (url) {
    const connection = await issuesDeps.loadConnection(projectId);
    const host = normalizeSiteHost(url);
    if (!host || !allowedSiteHosts(project, connection).includes(host) || !pageUrlKey(url)) {
      throw new PluginIssuesError(URL_NOT_IN_PROJECT, 'This URL is not on the website of the connected Odito project.', 400);
    }
    const result = await pageIssues(projectId, url);
    issues = result.issues;
    page = { url, audited_url: result.matchedUrl };
  } else {
    issues = await siteIssues(projectId);
  }

  // The plugin shows "Fix with AI" on these. A page the agent turns out not to be able to fix (its page builder, an old Bridge)
  // is refused with a reason when the button is clicked: checking that here would call the customer's site on every read.
  const fixable = await issuesDeps.fixableCodes(projectId);
  issues = issues.map((i) => ({ ...i, ai_fixable: fixable.has(i.issue_code) }));

  // Counts are taken before the severity filter, so the plugin can show the totals next to a filtered list.
  const counts = countBySeverity(issues);
  if (severity) issues = issues.filter((i) => i.severity === severity);

  return {
    ok: true,
    project: { name: project.project_name || null, main_url: project.main_url || null },
    last_audit_at: project.last_scraped_at ? new Date(project.last_scraped_at).toISOString() : null,
    ...(page ? { page } : {}),
    counts,
    issues,
  };
}

export default { getIssuesForInstallation };
