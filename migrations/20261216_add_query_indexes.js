/**
 * Migration 2026-12-16: indexes for query shapes that had no usable index (found by scanning every find / update /
 * count / aggregate $match in odito_backend/src and python_workers against the live index list).
 *
 *   npm run migrate:query-indexes -- status    lists each index: present / missing / clash
 *   npm run migrate:query-indexes -- up        builds the missing ones (idempotent)
 *   npm run migrate:query-indexes -- down      drops ONLY the indexes this file created (by name AND same keys)
 *
 * Database: MONGO_URI (+ MONGO_DB_NAME), the same settings the server uses. Pass --db <name> to target another database.
 *
 * Production safety: MongoDB 4.2+ builds every index with the "optimized" build. The collection keeps taking reads and
 * writes during the build; only a short exclusive lock is held at the very start and the very end. This is MongoDB's
 * equivalent of Postgres CREATE INDEX CONCURRENTLY, and there is no transaction to stay out of. On a replica set the
 * build runs on all data-bearing members at once (4.4+) and commits when a majority has finished. Indexes are built one
 * at a time so that only one build at a time uses the build memory (maxIndexBuildMemoryUsageMegabytes, 200 MB by default).
 *
 * These indexes are NOT declared in the Mongoose schemas on purpose: with autoIndex on, a schema declaration would
 * rebuild an index at the next server start and undo `down`. Several of the collections are written by python_workers
 * and have no Mongoose model at all.
 */
import { pathToFileURL } from 'node:url';

/** Every index this migration owns. `why` names the query that needs it (file:line at the time of writing). */
export const INDEXES = Object.freeze([
  // ── high: list pages, sign-in, dashboard polling, per-page worker writes ─────────────────────────────────────────
  { collection: 'seo_internal_links', key: { projectId: 1, discoveredAt: -1 }, priority: 'high',
    why: 'Links page list sorted by discoveredAt + count (projectLinks.service.js:46,82; projectSummary.service.js:29,76)' },
  { collection: 'seo_internal_links', key: { projectId: 1, url: 1 }, priority: 'high',
    why: 'Links into one page (urlSelectionController.js:130, CrawlGraphExtractor.js:67, page_analysis.py:642 update_many)' },
  { collection: 'seo_internal_links', key: { seo_jobId: 1, url: 1 }, priority: 'high',
    why: 'Links of one crawl job (seoProjectController.js:1217 count; page_analysis.py:560 update_many per analysed batch)' },
  { collection: 'seo_social_links', key: { projectId: 1, discoveredAt: -1 }, priority: 'high',
    why: 'Links page social list + count + platform summary (projectLinks.service.js:71,84,96; sameAsDiscovery.js:107)' },
  { collection: 'seo_social_links', key: { seo_jobId: 1 }, priority: 'high',
    why: 'Social links of one crawl job (seoProjectController.js:1223)' },
  // Not partial: a { $type: 'string' } filter is never used by the planner for an equality query (explain() showed a
  // COLLSCAN), and { $exists: true } excludes nobody because User.oauthProviderId defaults to null.
  { collection: 'users', key: { oauthProvider: 1, oauthProviderId: 1 }, priority: 'high',
    why: 'Google sign-in looks the user up by provider id (oauth.routes.js:527,674)' },
  { collection: 'jobs', key: { project_id: 1, jobType: 1, created_at: -1 }, priority: 'high',
    why: 'Newest job of a type for a project (seoProjectController.js:1198,1228; googleAdsController.js:621; urlSelectionController.js:60)' },
  { collection: 'seo_mainurl_snapshot', key: { project_id: 1, captured_at: -1 }, priority: 'high',
    why: 'Newest homepage screenshot on the project overview (seoProjectController.js:1320)' },
  // ── medium: issue / review / recommendation reads per page or per issue type ─────────────────────────────────────
  { collection: 'seo_page_issues', key: { projectId: 1, page_url: 1, issue_code: 1 }, priority: 'medium',
    why: 'Issues of one page (projectIssues.service.js:73, projectPages.service.js:89, pageCrawl.js:147,166, verifier.js:175, TaskHistoryService.js:113, altFixService.js:58)' },
  { collection: 'seo_page_issues', key: { projectId: 1, issue_code: 1, status: 1 }, priority: 'medium',
    why: 'Open issues of one type (agentSettingsController.js:58, eligibility.js:118, TaskVerificationService.js:864, contextExtractor.js:102)' },
  { collection: 'business_profile_reviews', key: { project_id: 1, business_location_id: 1, is_deleted: 1, review_create_time: -1 }, priority: 'medium',
    why: 'Reviews of one location (businessProfileReviewAnalyticsService.js:78, ReviewTextInsightsService.js:81, businessProfileController.js:850-864)' },
  { collection: 'seo_page_summary', key: { projectId: 1, page_url: 1 }, priority: 'medium',
    why: 'Page summary for recommendation context (contextExtractor.js:47,124)' },
  { collection: 'social_ai_usage', key: { 'reservations.at': 1 }, priority: 'medium',
    why: 'Stale quota reservation sweep (calendarQuotaService.js:248)' },
  // ── low: small collections, but the query runs on a schedule or on a user action with no index at all ───────────
  { collection: 'passwordresetsessions', key: { userId: 1 }, priority: 'low',
    why: 'Clear a user\'s unused reset sessions (passwordResetSessionService.js:36)' },
  { collection: 'verification_batches', key: { status: 1, aggregateStartedAt: 1 }, priority: 'low',
    why: 'Stuck-batch recovery sweep + admin count (verificationBatchRecoveryService.js:295, systemAdminVerificationOpsService.js:185)' },
  { collection: 'ai_campaign_optimization_executions', key: { draftId: 1, trigger: 1, status: 1, completedAt: -1 }, priority: 'low',
    why: 'Automation cooldown check (automationOrchestrator.js:169, automationPreviewService.js:62)' },
  { collection: 'ai_campaign_publish_attempts', key: { draftId: 1, status: 1 }, priority: 'low',
    why: 'Published attempt of a draft (campaignOptimizationService.js:310)' },
  { collection: 'ai_campaign_change_proposals', key: { draftId: 1, createdAt: -1 }, priority: 'low',
    why: 'Proposals of a draft, newest first (campaignProposalService.js:395)' },
].map((ix) => Object.freeze({ ...ix, name: indexName(ix.collection, ix.key) })));

/** idx_<collection>_<field>[_desc]... e.g. idx_jobs_project_id_jobType_created_at_desc */
export function indexName(collection, key) {
  return `idx_${collection}_${Object.entries(key).map(([f, d]) => `${f.replace(/\./g, '_')}${d === -1 ? '_desc' : ''}`).join('_')}`;
}

const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** @returns {Promise<Array<{ name, collection, state: 'present'|'missing'|'clash', clashWith?: string }>>} */
export async function status(db) {
  const out = [];
  for (const ix of INDEXES) {
    const existing = await db.collection(ix.collection).indexes().catch((e) => (e?.code === 26 ? [] : Promise.reject(e))); // 26: no collection yet
    const byName = existing.find((e) => e.name === ix.name);
    const byKey = existing.find((e) => sameKey(e.key, ix.key));
    if (byName && sameKey(byName.key, ix.key)) out.push({ name: ix.name, collection: ix.collection, state: 'present' });
    else if (byName || byKey) out.push({ name: ix.name, collection: ix.collection, state: 'clash', clashWith: (byName || byKey).name });
    else out.push({ name: ix.name, collection: ix.collection, state: 'missing' });
  }
  return out;
}

export async function up(db, { log = console.log } = {}) {
  const created = []; const skipped = [];
  for (const ix of INDEXES) {
    const t0 = Date.now();
    try {
      await db.collection(ix.collection).createIndex(ix.key, { name: ix.name, ...(ix.options || {}) });
      created.push(ix.name);
      log(`  built   ${ix.name} (${Date.now() - t0} ms)`);
    } catch (e) {
      // 85 IndexOptionsConflict / 86 IndexKeySpecsConflict: the same keys already exist under another name or options.
      if (e?.code === 85 || e?.code === 86) { skipped.push({ name: ix.name, reason: e.message }); log(`  skipped ${ix.name}: ${e.message}`); continue; }
      throw e;
    }
  }
  return { created, skipped };
}

/** Drops only an index that carries this migration's name AND keys, so an index someone else made is never dropped. */
export async function down(db, { log = console.log } = {}) {
  const dropped = [];
  for (const ix of [...INDEXES].reverse()) {
    const existing = await db.collection(ix.collection).indexes().catch((e) => (e?.code === 26 ? [] : Promise.reject(e)));
    const mine = existing.find((e) => e.name === ix.name && sameKey(e.key, ix.key));
    if (!mine) continue;
    await db.collection(ix.collection).dropIndex(ix.name);
    dropped.push(ix.name);
    log(`  dropped ${ix.name}`);
  }
  return { dropped };
}

async function main() {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  if (!['status', 'up', 'down'].includes(cmd)) { console.error('usage: migrate:query-indexes -- status|up|down [--db <name>]'); process.exit(2); }
  const dbFlag = rest.indexOf('--db');
  await import('dotenv/config');
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const db = client.db(dbFlag >= 0 ? rest[dbFlag + 1] : (process.env.MONGO_DB_NAME || undefined));
    console.log(`[query-indexes] ${cmd} on database "${db.databaseName}"`);
    if (cmd === 'status') for (const s of await status(db)) console.log(`  ${s.state.padEnd(8)} ${s.name}${s.clashWith ? ` (same keys or name as ${s.clashWith})` : ''}`);
    else console.log(JSON.stringify(await (cmd === 'up' ? up : down)(db), null, 2));
  } finally { await client.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
