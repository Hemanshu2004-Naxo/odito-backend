/**
 * Step 1 of the Author & Schema Auto-Fix: one facts document for one WordPress post.
 *
 *   WordPress side  -> Bridge 1.8.0 GET /page-facts/<postId> (environment, dates, content headings
 *                      with block paths, authors with Odito author fields, gravatar hash)
 *   Visitor side    -> python /api/page-structure-signals (the auditor's own extractor on the live,
 *                      cache-bypassed page + author archive load/noindex checks)
 *   Avatar          -> Gravatar existence by hash (avatarCheck.js)
 *
 * Pure merge in `mergeFacts`; I/O in `collectPageFacts` with injectable deps. Never writes.
 */
import oditoSeoBridgeService from '../../external_integration/service/oditoSeoBridgeService.js';
import { fetchPageStructure } from './pageStructureClient.js';
import { gravatarExists } from './avatarCheck.js';
import { isSiteAccessError } from '../../external_integration/signing/pushErrors.js';

export const FACTS_VERSION = 1;

/** v1 scope (approved 2026-12-10). Anything else gets manual_required from the rule engine. */
/** Bridge provider keys (ProviderRegistry): rank_math, yoast, aioseo, seopress, none, multiple. */
export const V1_SEO_PLUGINS = Object.freeze(['rank_math', 'yoast', 'none']);
export const V1_BUILDERS = Object.freeze(['gutenberg', 'classic', 'divi']);

export class PageFactsError extends Error {
  constructor(code, message, { action = null } = {}) {
    super(message);
    this.name = 'PageFactsError';
    this.code = code;
    /** What the user should do: 'reconnect' | 'update_bridge' | 'install_bridge' | null */
    this.action = action;
  }
}

export const RECONNECT_MESSAGES = Object.freeze({
  PERMISSION_DENIED: 'The WordPress account connected to Odito cannot edit this post, so Odito cannot check or fix it. '
    + 'Reconnect WordPress in Odito with an Administrator or Editor account (an Author can only edit their own posts).',
  INVALID_CREDENTIALS: 'WordPress rejected the saved login (the Application Password may have been revoked or the user removed). '
    + 'Reconnect WordPress in Odito.',
});

/** Turns a Bridge permission / login failure into a clear "reconnect" error; anything else passes through. */
function asReconnect(err) {
  if (isSiteAccessError(err)) return new PageFactsError(err.code, err.message, { action: 'reconnect' }); // plugin connection: its own words
  const text = RECONNECT_MESSAGES[err?.code];
  return text ? new PageFactsError('RECONNECT_REQUIRED', text, { action: 'reconnect' }) : err;
}

const ARTICLE_TYPES = new Set(['Article', 'BlogPosting', 'NewsArticle', 'TechArticle', 'Report', 'ScholarlyArticle',
  'SocialMediaPosting', 'LiveBlogPosting', 'OpinionNewsArticle', 'AnalysisNewsArticle', 'ReportageNewsArticle',
  'ReviewNewsArticle', 'BackgroundNewsArticle', 'AskPublicNewsArticle', 'MedicalScholarlyArticle',
  'SatiricalArticle', 'AdvertiserContentArticle', 'DiscussionForumPosting']);
const typesOf = (n) => (Array.isArray(n?.['@type']) ? n['@type'] : [n?.['@type']]).filter((t) => typeof t === 'string');
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\/+$/, '');

/**
 * The Person @id the Article node's `author` points at for this WordPress author: never the site's
 * own Person/Organization node (that is the publisher). Match by url/@id = archive URL, then by name,
 * then (one author, one article author reference) by position.
 */
export function existingPersonIdFor(author, graph, authorCount) {
  const byId = new Map(graph.filter((n) => typeof n?.['@id'] === 'string').map((n) => [n['@id'], n]));
  const refs = [];
  for (const node of graph) {
    if (!typesOf(node).some((t) => ARTICLE_TYPES.has(t))) continue;
    const list = Array.isArray(node.author) ? node.author : [node.author];
    for (const a of list) if (a && typeof a === 'object' && typeof a['@id'] === 'string') refs.push(a['@id']);
  }
  const unique = [...new Set(refs)];
  const archive = norm(author.archive_url);
  for (const id of unique) {
    const target = byId.get(id) || {};
    if (archive && (norm(id) === archive || norm(id).replace(/#.*$/, '') === archive || norm(target.url) === archive)) return id;
  }
  for (const id of unique) {
    const target = byId.get(id);
    if (target && norm(target.name) && norm(target.name) === norm(author.display_name)) return id;
  }
  return authorCount === 1 && unique.length === 1 ? unique[0] : null;
}

export function scopeOf(environment) {
  const reasons = [];
  if (!V1_SEO_PLUGINS.includes(environment?.seo_plugin)) reasons.push(`seo_plugin:${environment?.seo_plugin || 'unknown'}`);
  if (!V1_BUILDERS.includes(environment?.builder)) reasons.push(`builder:${environment?.builder || 'unknown'}`);
  return { supported: reasons.length === 0, reasons };
}

/**
 * @param {{ wordpress: object, rendered: object, gravatar: Record<string, boolean|null> }} parts
 */
export function mergeFacts({ wordpress, rendered, gravatar = {} }) {
  // A Python worker started before microdata/RDFa detection existed: refuse instead of planning with a gap.
  const inline = rendered?.signals?.inline_schema;
  if (!inline || !Array.isArray(inline.microdata_types) || !Array.isArray(inline.rdfa_types)) {
    throw new PageFactsError('ANALYZER_OUTDATED', 'The page analyzer is out of date (no microdata/RDFa detection). Restart the Python worker and try again.');
  }
  const graph = Array.isArray(rendered?.graph) ? rendered.graph : [];
  const checks = new Map((rendered?.checks || []).map((c) => [norm(c.url), c]));
  const wpAuthors = Array.isArray(wordpress?.authors) ? wordpress.authors : [];
  const authors = wpAuthors.map((a) => {
    const check = checks.get(norm(a.archive_url)) || null;
    const hash = a.avatar?.gravatar_hash || null;
    return {
      ...a,
      archive: check ? { ok: !!check.ok, indexable: check.indexable ?? null, robots: check.robots ?? null, error: check.error ?? null } : null,
      avatar: { ...a.avatar, gravatar_exists: hash ? (gravatar[hash] ?? null) : null },
      existing_person_id: existingPersonIdFor(a, graph, wpAuthors.length),
    };
  });
  return {
    facts_version: FACTS_VERSION,
    bridge_version: wordpress?.bridge_version || null,
    collected_at: wordpress?.collected_at || null,
    page: wordpress?.page || null,
    environment: wordpress?.environment || null,
    scope: scopeOf(wordpress?.environment),
    post: { ...(wordpress?.post || {}), meta_description_rendered: rendered?.meta_description ?? null },
    content: wordpress?.content || null,
    authors,
    rendered: {
      fetched_url: rendered?.fetched_url || null,
      title: rendered?.title ?? null,
      canonical: rendered?.canonical ?? null,
      robots: rendered?.robots ?? null,
      graph,
      invalid_json_ld_blocks: rendered?.invalid_json_ld_blocks || 0,
      signals: rendered?.signals || null,
      // python shared/page_schema_type.py on the live page: what it is and which schema types contradict that
      page_type: rendered?.page_type || null,
      service: rendered?.service || null, // python shared/service_facts.py, service pages only
      schema_sources: Array.isArray(rendered?.schema_sources) ? rendered.schema_sources : [],
    },
  };
}

/**
 * @param {{ connection: object, postId: number, beforeRender?: (url: string) => Promise<void> }} input
 *   beforeRender runs after the WordPress facts (which give the URL) and before the live page is read: the
 *   preview runs the fresh single-page crawl there, so issues and facts describe the same moment.
 * @param {{ bridge?: object, pageStructure?: Function, avatar?: Function }} [deps]
 */
export async function collectPageFacts({ connection, postId, beforeRender = null }, deps = {}) {
  const bridge = deps.bridge || oditoSeoBridgeService;
  const pageStructure = deps.pageStructure || fetchPageStructure;
  const avatar = deps.avatar || gravatarExists;

  let status;
  try {
    status = await bridge.getBridgeStatus(connection);
  } catch (err) {
    throw asReconnect(err);
  }
  if (!status.installed) throw new PageFactsError('BRIDGE_NOT_INSTALLED', 'The Odito plugin is not active on this site.', { action: 'install_bridge' });
  if (!status.pageFactsSupported) throw new PageFactsError('BRIDGE_TOO_OLD', 'Update the Odito plugin on this site, then try again.', { action: 'update_bridge' });

  let wordpress;
  try {
    wordpress = await bridge.readPageFacts(connection, postId);
  } catch (err) {
    throw asReconnect(err);
  }
  const url = wordpress?.page?.url;
  if (!url) throw new PageFactsError('NO_PERMALINK', 'WordPress did not return a public address for this post.');
  if (wordpress.page.post_status !== 'publish') throw new PageFactsError('NOT_PUBLISHED', 'Only published posts and pages can be checked.');

  if (beforeRender) await beforeRender(url);

  const archiveUrls = (wordpress.authors || []).map((a) => a.archive_url).filter(Boolean);
  const rendered = await pageStructure({ url, checkUrls: archiveUrls, bypassCache: true });

  const gravatar = {};
  for (const a of wordpress.authors || []) {
    const h = a.avatar?.source === 'gravatar' ? a.avatar.gravatar_hash : null;
    if (h && !(h in gravatar)) gravatar[h] = await avatar(h);
  }
  return mergeFacts({ wordpress, rendered, gravatar });
}
