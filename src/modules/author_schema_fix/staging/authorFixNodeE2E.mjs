import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB (must stay first)
/**
 * STAGING-ONLY end-to-end check of the Author & Schema Auto-Fix against the disposable local WordPress
 * (.tools/wordpress, SQLite) with the REAL Odito SEO Bridge (1.10.0), switching the active SEO plugin per case:
 * Rank Math, Yoast and no SEO plugin, each with block-editor, Classic and Divi content (the Divi theme is not installed:
 * its shortcodes print as text, the headings inside its text modules are real), plus one case behind a page cache.
 * Every supported case: preview -> approve (fingerprint) -> apply -> reverify -> rollback through the service + fix
 * ledger -> the rollback confirmed on a live read; then apply -> a crawl where the rule still fails -> automatic rollback.
 * Outside v1 (AIOSEO, SEOPress, Elementor, a theme-printed H1): steps only, and apply changes nothing.
 * E2E_CASES=comma,separated,name,parts runs a subset. Never point it at a production site.
 *
 *   MONGO_URI=mongodb://localhost:27017/odito_test_author_fix_e2e node src/modules/author_schema_fix/staging/authorFixNodeE2E.mjs
 *   (from odito_backend/; PHP + WP-CLI + the staging WordPress under ../.tools; Python with python_workers deps)
 *
 * Real: WordPress + the plugins, the Bridge over HTTP with an Application Password, the Bridge client, the page-facts
 * collector, the Python page-structure extractor (run locally on the page fetched from localhost with cache busting),
 * the rule engine, the validator, preview -> apply with the plan fingerprint, the executor, the Person ledger and fix
 * records (throwaway Mongo), the Bridge's snapshots / revisions / cache purge, the cache-bypassing live check, the
 * reverify verdict with the auditor's OWN rules (python_workers/scraper/tools/audit_html_rules.py: the crawler's
 * extractor + rule engine run on the page fetched from localhost), automatic and manual per-issue rollback.
 * Supplied: the worker's single-page crawl (it cannot crawl a localhost site). Preview plans for a fixed list of
 * issues (so every write path runs on every case); reverify gets the issues the auditor's rules raise on the live
 * page, or, per case, a forced "still failing" crawl (automatic rollback) and a stale cached copy (nothing decided).
 * The audit tool opens the throwaway database odito_test_audit_html (drop it afterwards).
 *
 * Restores the active plugins, deletes its posts / author / Application Password and drops nothing else.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

process.env.WORDPRESS_ALLOW_PRIVATE_HOSTS = 'true';

const { default: oditoSeoBridgeService } = await import('../../external_integration/service/oditoSeoBridgeService.js');
const { collectPageFacts } = await import('../collector/pageFactsCollector.js');
const { previewFix, approvePlan, applyPlan, startReverify, rollbackFixes } = await import('../service/fixPlanService.js');
const { headingsFromHtml } = await import('../service/pageCrawl.js');
const { default: WordPressFixRecord } = await import('../../external_integration/model/WordPressFixRecord.js');
const { default: AuthorPersonLedger } = await import('../model/AuthorPersonLedger.js');
const { default: AuthorSchemaFixPlan } = await import('../model/AuthorSchemaFixPlan.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..', '..', '..');
const PHP = path.join(ROOT, '.tools', 'php', 'php.exe');
const WPCLI = path.join(ROOT, '.tools', 'wp-cli.phar');
const WP = path.join(ROOT, '.tools', 'wordpress');
const PY_DIR = path.join(ROOT, 'python_workers');
const SITE = 'http://localhost:8899';
const run = Date.now().toString(36);
const results = { pass: 0, fail: 0 };
const cleanup = [];

const check = (label, ok, detail = '') => { results[ok ? 'pass' : 'fail'] += 1; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : `  -> ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}`}`); };
const wp = (...args) => execFileSync(PHP, [WPCLI, `--path=${WP}`, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bust = (url) => `${url}${url.includes('?') ? '&' : '?'}odito_nocache=${Date.now()}`;

// A page cache in front of the staging site, like a CDN Odito cannot purge: it keys on the FULL request URL and ignores
// request headers (no-cache included). On while the flag file exists.
const CACHE_FLAG = path.join(os.tmpdir(), `odito_authorfix_e2e_cache_on_${run}`);
const CACHE_DIR = path.join(os.tmpdir(), `odito_authorfix_e2e_cache_${run}`);
const pageCache = {
  on() { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(CACHE_FLAG, '1'); },
  off() { fs.rmSync(CACHE_FLAG, { force: true }); fs.rmSync(CACHE_DIR, { recursive: true, force: true }); },
};

function startServer() {
  const router = path.join(os.tmpdir(), `odito_authorfix_e2e_router_${run}.php`);
  fs.writeFileSync(router, `<?php
$root = $_SERVER['DOCUMENT_ROOT'];
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
// WP-Cron must never run here: a cron request (e.g. the loopback wp-cli makes) would start background auto-updates
if (basename((string) $path) === 'wp-cron.php') { http_response_code(204); return true; }
if ($path !== '/' && is_file($root . $path)) { return false; }
$flag = getenv('ODITO_E2E_PAGE_CACHE_FLAG');
if ($flag && is_file($flag) && $_SERVER['REQUEST_METHOD'] === 'GET' && strpos($path, '/wp-json') !== 0 && strpos($path, '/wp-admin') !== 0 && strpos($path, '/wp-login') !== 0 && strpos($_SERVER['REQUEST_URI'], 'rest_route') === false) {
  $cached = getenv('ODITO_E2E_PAGE_CACHE_DIR') . '/' . md5($_SERVER['REQUEST_URI']) . '.html';
  if (is_file($cached)) { header('Content-Type: text/html; charset=UTF-8'); header('X-E2E-Cache: HIT'); readfile($cached); return true; }
  ob_start(function ($buf) use ($cached) { if (http_response_code() === 200 && strlen($buf) > 500) { @file_put_contents($cached, $buf); } return $buf; });
}
$_SERVER['SCRIPT_NAME'] = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = $root . '/index.php';
define('RANK_MATH_REGISTRATION_SKIP', true);
// test page loads must not start WP-Cron / background auto-updates (they put the site in maintenance mode)
define('DISABLE_WP_CRON', true);
define('AUTOMATIC_UPDATER_DISABLED', true);
require $root . '/index.php';
`);
  cleanup.push(() => fs.rmSync(router, { force: true }));
  const server = spawn(PHP, ['-S', 'localhost:8899', '-t', WP, router], { stdio: 'ignore', env: { ...process.env, ODITO_E2E_PAGE_CACHE_FLAG: CACHE_FLAG, ODITO_E2E_PAGE_CACHE_DIR: CACHE_DIR } });
  cleanup.push(() => server.kill());
  cleanup.push(() => pageCache.off());
}
async function waitForRest() {
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${SITE}/wp-json/`)).ok) return; } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('the staging server did not start');
}

/** The auditor's own extractor (python_workers/api/page_structure.py) on the page fetched with cache busting. */
async function pageStructureLocal({ url, checkUrls = [] }) {
  const html = await (await fetch(bust(url), { headers: { 'Cache-Control': 'no-cache' } })).text();
  const py = spawnSync('python', ['-c', 'import sys,json; from api.page_structure import analyze_html; print(json.dumps(analyze_html(sys.stdin.read(), gravatar_checker=None)))'], { cwd: PY_DIR, input: html, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
  if (py.status !== 0) throw new Error(`python extractor failed: ${py.stderr.slice(-600)}`);
  const data = JSON.parse(py.stdout);
  const checks = [];
  for (const u of checkUrls) {
    const r = await fetch(bust(u));
    const body = await r.text();
    checks.push({ url: u, ok: r.ok, indexable: r.ok && !/<meta[^>]+name=["']robots["'][^>]+noindex/i.test(body), robots: null, error: null });
  }
  return { ...data, fetched_url: url, checks };
}

function jsonLdNodes(html) {
  const nodes = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (v['@graph']) walk(v['@graph']); if (v['@type'] || v['@id']) nodes.push(v); } };
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1])); } catch { /* invalid block */ }
  }
  return nodes;
}
const renderedNodes = async (url) => jsonLdNodes(await (await fetch(bust(url))).text());

const RULE_IDS = ['invalid_schema_type', 'article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo', 'multiple_h1_tags', 'heading_hierarchy_skipped'];
/** The auditor's own extractor + rule engine on one HTML copy (offline; nothing stored). */
function auditLocal(html, url) {
  const py = spawnSync('python', ['-W', 'ignore', '-m', 'scraper.tools.audit_html_rules', url, ...RULE_IDS], {
    cwd: PY_DIR, input: html, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', AUDIT_HTML_MONGODB_URI: 'mongodb://localhost:27017/odito_test_audit_html' },
  });
  if (py.status !== 0) throw new Error(`audit_html_rules failed: ${py.stderr.slice(-600)}`);
  return JSON.parse(py.stdout.trim().split('\n').at(-1));
}
/** A "fresh crawl" of the live page: the auditor's issues + the copy the crawler would store. */
function crawlFrom(html, url, { forceFail = null } = {}) {
  const audit = auditLocal(html, url);
  const auditIssues = forceFail ? forceFail.map((rule_id) => ({ rule_id, data_path: 'e2e.forced', issue_message: 'E2E: the crawl reports this rule still failing' })) : audit.issues;
  return { runId: `e2e-${run}`, completedAt: new Date(), auditIssues, crawledPage: { fresh: true, graph: audit.structured_data, headings: headingsFromHtml(html) } };
}
const liveCrawl = (opts) => async ({ url }) => crawlFrom(await (await fetch(bust(url), { headers: { 'Cache-Control': 'no-cache' } })).text(), url, opts);
/**
 * The crawl through the crawler's OWN fetcher (python fetcher.fetch_html): bypass = the verification scrape (unique
 * query parameter + no-cache headers), no bypass = a normal audit scrape. Then the auditor's extractor + rules.
 */
const crawlerCrawl = ({ bypass = true, forceFail = null } = {}) => async ({ url }) => {
  const py = spawnSync('python', ['-W', 'ignore', '-m', 'scraper.tools.audit_html_rules', '--fetch', ...(bypass ? ['--cache-bypass'] : []), url, ...RULE_IDS], {
    cwd: PY_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', AUDIT_HTML_MONGODB_URI: 'mongodb://localhost:27017/odito_test_audit_html' },
  });
  if (py.status !== 0) throw new Error(`audit_html_rules --fetch failed: ${py.stderr.slice(-600)}`);
  const audit = JSON.parse(py.stdout.trim().split('\n').at(-1));
  if (audit.fetched?.status !== 200) throw new Error(`crawler fetch got HTTP ${audit.fetched?.status}`);
  const auditIssues = forceFail ? forceFail.map((rule_id) => ({ rule_id, data_path: 'e2e.forced', issue_message: 'E2E: the crawl reports this rule still failing' })) : audit.issues;
  return { runId: `e2e-${run}`, completedAt: new Date(), auditIssues, crawledPage: { fresh: true, graph: audit.structured_data, headings: headingsFromHtml(audit.raw_html) } };
};

const PLUGINS = { rank_math: 'seo-by-rank-math', yoast: 'wordpress-seo', aioseo: 'all-in-one-seo-pack', seopress: 'wp-seopress' };
function usePlugin(which) {
  for (const [key, slug] of Object.entries(PLUGINS)) {
    if (key === which) wp('plugin', 'activate', slug);
    else wp('plugin', 'deactivate', slug);
  }
}

const GUTENBERG = [
  '<!-- wp:paragraph -->\n<p>Technical SEO decides whether search engines can crawl, render and index your pages.</p>\n<!-- /wp:paragraph -->',
  '<!-- wp:heading -->\n<h2 class="wp-block-heading">Why crawlability matters</h2>\n<!-- /wp:heading -->',
  '<!-- wp:heading {"level":4} -->\n<h4 class="wp-block-heading">Robots rules</h4>\n<!-- /wp:heading -->',
  '<!-- wp:paragraph -->\n<p>Check robots.txt and meta robots on every template.</p>\n<!-- /wp:paragraph -->',
  '<!-- wp:heading {"level":4} -->\n<h4 class="wp-block-heading">Sitemaps</h4>\n<!-- /wp:heading -->',
  '<!-- wp:paragraph -->\n<p>Submit one XML sitemap per content type.</p>\n<!-- /wp:paragraph -->',
].join('\n\n');
const CLASSIC = '<p>Intro text about audits.</p>\n<h2>What we audit</h2>\n<p>Everything.</p>\n<h4>Page speed</h4>\n<p>Core Web Vitals.</p>';
// Divi page content (the Divi theme is not installed in staging, so its shortcodes print as text; the headings inside
// the text modules render as real headings, which is what the Divi adapter edits).
const DIVI = '[et_pb_section fb_built="1"][et_pb_row][et_pb_column type="4_4"][et_pb_text]<p>Divi intro about link audits.</p>\n<h2>How we audit links</h2>\n<p>We check every internal link.</p>\n<h4>Broken links</h4>\n<p>Fix or remove them.</p>[/et_pb_text][/et_pb_column][/et_pb_row][/et_pb_section]';

// A WordPress PAGE that Rank Math marks as an Article (its default for pages): the audit's "Invalid Article schema on
// Service page" (naxonify.com/service/... 2026-12). The fix removes the Article node through the schema overrides.
const SERVICE_PAGE_ARTICLE = [{ rule_id: 'invalid_schema_type', detected_value: 'Found: Article | Page type: Service', context: { invalid_types: ['Article'], suggested: 'BreadcrumbList, FAQPage, Service' } }];
const AUDIT_ISSUES = ['article_schema', 'person_schema_linked', 'heading_hierarchy_skipped', 'author_name_bio', 'author_photo'].map((rule_id) => ({ rule_id }));

/**
 * mode: 'verify'       reverify with the auditor's rules on the live page -> every written issue verified; then manual rollback
 *       'auto_rollback' the crawl reports every written rule still failing -> each issue rolled back automatically
 *       'stale'        first a crawl that saw the page as it was before the fix -> nothing decided or rolled back;
 *                      then the auditor's rules on the live page -> verified; then manual rollback
 */
async function runCase({ name, plugin, content, authorId, connection, ids, expect = {}, withPageCache = false, postType = 'post', auditIssues = AUDIT_ISSUES }) {
  console.log(`\n== ${name} ==`);
  usePlugin(plugin);
  // warm-up: the first page load after activating a plugin can do one-off setup work (Yoast builds its tables), which
  // must not count against the service's normal request timeout
  const warmStart = Date.now();
  await fetch(bust(`${SITE}/`), { signal: AbortSignal.timeout(180_000) }).then((r) => r.text()).catch(() => {});
  console.log(`  warm-up after switching to ${plugin}: ${Date.now() - warmStart} ms`);
  const status = await oditoSeoBridgeService.getBridgeStatus(connection);
  check(`${name}: Bridge reports provider ${plugin}`, status.provider === plugin && status.authorSchemaFixSupported, status);

  const postId = Number(wp('post', 'create', `--post_type=${postType}`, `--post_title=Odito E2E ${name} ${run}`, '--post_status=publish', `--post_author=${authorId}`, `--post_content=${content}`, '--porcelain'));
  cleanup.push(() => { try { wp('post', 'delete', String(postId), '--force'); } catch { /* gone */ } });
  const url = wp('post', 'url', String(postId));
  const htmlBefore = await (await fetch(bust(url))).text();
  const nodesBefore = jsonLdNodes(htmlBefore);
  const contentBefore = wp('post', 'get', String(postId), '--field=post_content');

  const collect = (input) => collectPageFacts(input, { pageStructure: pageStructureLocal });
  if (process.env.E2E_DUMP) { fs.writeFileSync(path.join(process.env.E2E_DUMP, `facts_${plugin}.json`), JSON.stringify(await collect({ connection, postId }), null, 1)); fs.writeFileSync(path.join(process.env.E2E_DUMP, `page_${plugin}.html`), htmlBefore); }
  const deps = { collect, crawl: async () => ({ runId: `e2e-${run}`, completedAt: new Date(), auditIssues }) };

  /** preview -> approve -> apply through authorSchemaFix's service, then independent checks of WordPress and the live page */
  async function applyRound(round) {
    const label = `${name} [round ${round}]`;
    const plan = await previewFix({ ...ids, connection, postId }, deps);
    const statuses = Object.fromEntries(plan.issues.map((i) => [i.key, i.status]));
    console.log(`  plan: ${JSON.stringify(statuses)}`);
    if (round === 1) {
      for (const [key, st] of Object.entries(expect)) check(`${name}: ${key} planned as ${st}`, statuses[key] === st, { got: statuses[key], issue: plan.issues.find((i) => i.key === key)?.reasons });
      for (const i of plan.issues.filter((x) => x.status === 'manual_required')) console.log(`    manual ${i.key}: ${[...i.reasons, ...i.ops.filter((o) => o.op === 'manual.instruction').map((o) => `${o.code}: ${o.text}`)].join(' | ').slice(0, 400)}`);
      check(`${name}: preview built a plan with a fingerprint`, /^[0-9a-f]{64}$/.test(plan.fingerprint));
      check(`${name}: no Haiku dry-run data in the plan`, !JSON.stringify(plan).includes('dry_run') && !JSON.stringify(plan).includes('claude-haiku'));
    }
    const writable = plan.issues.filter((i) => ['auto_fix', 'approval_required'].includes(i.status));
    check(`${label}: at least one issue to write`, writable.length > 0, statuses);
    check(`${label}: every writable issue passed validation`, writable.every((i) => i.validation?.passed), writable.map((i) => [i.key, i.validation]));

    if (round === 1) {
      let refused = null;
      try { await approvePlan({ planId: plan.id, projectId: ids.projectId, userId: ids.userId, fingerprint: 'f'.repeat(64) }); } catch (e) { refused = e.code; }
      check(`${name}: approving with a different fingerprint is refused`, refused === 'FINGERPRINT_MISMATCH', refused);
    }
    const toApply = await approvePlan({ planId: plan.id, projectId: ids.projectId, userId: ids.userId, fingerprint: plan.fingerprint });
    check(`${label}: approved with the plan's fingerprint`, toApply.status === 'approved', toApply.status);
    const res = await applyPlan({ planId: toApply.id, projectId: ids.projectId, connection, userId: ids.userId }, deps);
    console.log(`  apply: ${res.code} ${JSON.stringify(res.plan.results.map((r) => [r.issueKey, r.status]))}`);
    check(`${label}: apply wrote every issue and found it on the live page (waiting for the crawl)`, res.code === 'VERIFYING' && res.records.every((r) => r.status === 'verifying'), res.plan.results);

    if (process.env.E2E_DUMP && round === 1) {
      const { runEngine } = await import('../rules/engine.js');
      const fresh = await collect({ connection, postId });
      const again = await runEngine(fresh, { auditIssues: AUDIT_ISSUES, judgments: { enabled: false, authorName: async () => null, knowsAbout: async () => null } });
      fs.writeFileSync(path.join(process.env.E2E_DUMP, `after_${name.replace(/\W+/g, '_')}.json`), JSON.stringify({ plan: again, graph: fresh.rendered.graph, authors: fresh.authors }, null, 1));
    }
    // independent checks of the live page (cache-busted fetch) and WordPress
    const nodesAfter = await renderedNodes(url);
    const contentAfter = wp('post', 'get', String(postId), '--field=post_content');
    for (const record of res.records) {
      for (const unit of record.target.units) {
        if (unit.kind === 'person') {
          const node = nodesAfter.find((n) => n['@id'] === unit.nodeId);
          check(`${label}: Person ${unit.nodeId} shows ${Object.keys(unit.values).join(', ')}`, node && Object.entries(unit.values).every(([k, v]) => JSON.stringify(node[k]) === JSON.stringify(v)), node);
          const persons = nodesAfter.filter((n) => [].concat(n['@type']).includes('Person') && n['@id'] === unit.nodeId);
          check(`${label}: exactly one Person node for the author`, persons.length === 1, persons.length);
        }
        if (unit.kind === 'schema') {
          for (const op of unit.ops.filter((o) => o.op === 'schema_evidence.update')) {
            const art = op.match === 'article_type' ? nodesAfter.find((n) => /Article|BlogPosting/.test([].concat(n['@type']).join())) : nodesAfter.find((n) => n['@id'] === op.node_id);
            check(`${label}: Article shows ${Object.keys(op.fields).join(', ')}`, art && Object.entries(op.fields).every(([k, v]) => JSON.stringify(art[k]) === JSON.stringify(v)), art);
          }
          const articles = nodesAfter.filter((n) => /^(Article|BlogPosting|NewsArticle)$/.test([].concat(n['@type'])[0] || ''));
          check(`${label}: at most one Article on the page`, articles.length <= 1, articles.map((a) => a['@id']));
        }
        if (unit.kind === 'headings') {
          check(`${label}: WordPress revision saved before the heading write`, unit.revisionId > 0 && wp('post', 'get', String(unit.revisionId), '--field=post_content') === contentBefore);
          check(`${label}: content changed only in heading levels`, contentAfter.replace(/<\/?h[1-6]|"level":\d,?|\{\}|<!-- wp:heading [^>]*-->/g, '') === contentBefore.replace(/<\/?h[1-6]|"level":\d,?|\{\}|<!-- wp:heading [^>]*-->/g, ''));
        }
      }
    }
    let snaps = [];
    try {
      let raw = JSON.parse(wp('post', 'meta', 'get', String(postId), '_odito_fix_snapshots', '--format=json') || '[]');
      if (typeof raw === 'string') raw = JSON.parse(raw);
      snaps = Array.isArray(raw) ? raw : Object.values(raw || {});
    } catch { /* no snapshot meta: no post write */ }
    check(`${label}: Bridge kept a snapshot per post write`, snaps.length >= res.records.flatMap((r) => r.target.units).filter((u) => u.kind !== 'person').length, snaps.map((s) => s.kind));
    const ledger = await personLedger();
    for (const record of res.records.filter((r) => r.target.units.some((u) => u.kind === 'person'))) {
      check(`${label}: Person ledger references the fix for every field it wrote`, Object.values(ledger).some((f) => (f.refs || []).some((id) => String(id) === String(record._id))), ledger);
    }
    return { plan, res, contentAfter };
  }

  const reverify = async (res, crawl) => {
    const started = await startReverify({ planId: res.plan.id, projectId: ids.projectId, taskId: ids.taskId, connection, userId: ids.userId }, { collect, crawl });
    const done = await started.run();
    console.log(`  reverify: ${done.status} ${JSON.stringify(done.results.map((r) => [r.issueKey, r.status, r.message && r.message.slice(0, 160)]))}`);
    if (done.job?.error) console.log(`    job error: ${JSON.stringify(done.job.error)}`);
    return done;
  };
  const recordsOf = (res) => WordPressFixRecord.find({ _id: { $in: res.records.map((r) => r._id) } }).lean();
  async function personLedger() {
    const doc = await AuthorPersonLedger.findOne({ connectionId: ids.connectionId, wpUserId: authorId }).lean();
    return doc?.fields || {};
  }
  function wpMeta(kind, id, key) {
    try {
      let raw = wp(kind, 'meta', 'get', String(id), key, '--format=json');
      if (typeof raw === 'string' && raw.startsWith('"')) raw = JSON.parse(raw);
      return typeof raw === 'string' ? JSON.parse(raw || 'null') : raw;
    } catch { return null; } // wp-cli exits non-zero when the meta does not exist
  }

  /** after a rollback through the service: the fix ledger, the Person ledger, the Bridge's stored overrides and the page */
  async function checkRolledBack(label, res) {
    const recs = await recordsOf(res);
    check(`${label}: fix ledger: every record rolled_back by the service, fields restored, no conflict`, recs.every((r) => r.status === 'rolled_back' && r.rollback.restoredFields.length > 0 && !r.rollback.conflictFields.length), recs.map((r) => [r.target.issueKey, r.status, r.rollback]));
    check(`${label}: every rollback confirmed on a live read of the page (rollback stage verified)`, recs.every((r) => r.rollback?.status === 'verified' && r.rollback?.rendered?.status === 'verified'), recs.map((r) => [r.target.issueKey, r.rollback?.status, r.rollback?.rendered?.reasons]));
    const ledger = await personLedger();
    check(`${label}: Person ledger: no field still referenced`, Object.values(ledger).every((f) => !(f.refs || []).length), ledger);
    check(`${label}: Person overrides removed from WordPress`, wpMeta('user', authorId, '_odito_person_overrides') === null, wpMeta('user', authorId, '_odito_person_overrides'));
    const overrides = wpMeta('post', postId, '_odito_schema_overrides');
    const left = Object.keys(overrides?.issues || {}).filter((k) => res.records.some((r) => r.target.issueKey === k));
    check(`${label}: Bridge holds no schema override for the rolled-back issues`, left.length === 0, left);
    const contentRolled = wp('post', 'get', String(postId), '--field=post_content');
    check(`${label}: content back to the original bytes`, contentRolled === contentBefore);
    const strip = (nodes) => JSON.stringify(nodes.map((n) => ({ id: n['@id'] || null, type: n['@type'], keys: Object.keys(n).sort() })).sort((a, b) => String(a.id).localeCompare(String(b.id))));
    const nodesRolled = await renderedNodes(url);
    check(`${label}: structured data back to the original (nodes, types, fields)`, strip(nodesRolled) === strip(nodesBefore), { before: strip(nodesBefore), after: strip(nodesRolled) });
    const planAfter = await AuthorSchemaFixPlan.findById(res.plan.id).lean();
    check(`${label}: plan rolled_back, job slot free`, planAfter.status === 'rolled_back' && planAfter.job.state !== 'running', [planAfter.status, planAfter.job]);
  }

  // ── round 1: apply -> reverify (a stale cached copy decides nothing; then the auditor's rules on the fixed page)
  //            -> rollback requested per issue through the service
  if (withPageCache) {
    pageCache.on();
    const primed = await (await fetch(url)).text(); // a visitor: the cache now holds the page as it is before the fix
    check(`${name}: page cache primed with the original page`, primed.includes('<h4'), primed.slice(0, 200));
  }
  const r1 = await applyRound(1);
  const rulesWritten = [...new Set(r1.res.records.map((r) => r.target.ruleId))];
  let staleCrawl = async () => crawlFrom(htmlBefore, url, { forceFail: rulesWritten });
  if (withPageCache) {
    const visitor = await fetch(url);
    const body = await visitor.text();
    check(`${name}: after the fix a visitor still gets the stale cached copy (the cache ignores purges and no-cache)`, visitor.headers.get('x-e2e-cache') === 'HIT' && body.includes('<h4'), visitor.headers.get('x-e2e-cache'));
    staleCrawl = crawlerCrawl({ bypass: false }); // a normal (non-verification) scrape: gets the cached copy
  }
  const stale = await reverify(r1.res, staleCrawl);
  check(`${name}: crawler served an older cached copy -> verify_pending, nothing rolled back`, stale.status === 'verifying' && stale.results.every((r) => r.status === 'verify_pending'), stale.results);
  const staleRecs = await recordsOf(r1.res);
  check(`${name}: older cached copy -> records unverifiable (CRAWL_SAW_OLDER_COPY)`, staleRecs.every((r) => r.verification.rendered.status === 'unverifiable' && r.verification.rendered.reasonCode === 'CRAWL_SAW_OLDER_COPY'), staleRecs.map((r) => r.verification.rendered));
  check(`${name}: older cached copy -> the fix is still on the page`, wp('post', 'get', String(postId), '--field=post_content') === r1.contentAfter);

  // the verification scrape: the crawler's own fetcher with the cache bypass
  const verified = await reverify(r1.res, crawlerCrawl({ bypass: true }));
  const recs = await recordsOf(r1.res);
  for (const r of recs) {
    const audit = r.verification.rendered.fields.find((f) => f.field.startsWith('audit rule'));
    check(`${name}: auditor's rule ${r.target.ruleId} passes on the fixed page (${r.target.issueKey})`, r.status === 'verified', { status: r.status, audit, reasons: r.verification.rendered.reasons });
  }
  check(`${name}: plan verified`, verified.status === 'verified', verified.status);
  for (const key of [...r1.res.records.map((r) => r.target.issueKey)].reverse()) {
    const rb = await rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: [key], connection, userId: ids.userId }, { collect });
    check(`${name}: rollback ${key} through the service`, rb.results.every((x) => x.status === 'rolled_back'), rb.results);
  }
  await checkRolledBack(`${name} [rollback requested]`, r1.res);

  // ── round 2: apply again -> reverify where the audit rule still fails -> automatic rollback through the service
  const r2 = await applyRound(2);
  const failed = await reverify(r2.res, crawlerCrawl({ bypass: true, forceFail: rulesWritten }));
  check(`${name}: rule still failing on a crawl that saw the change -> every issue rolled back automatically`, failed.status === 'rolled_back' && failed.results.every((r) => r.status === 'rolled_back' && r.autoRolledBack), failed.results);
  const failedRecs = await recordsOf(r2.res);
  check(`${name}: records carry AUDIT_RULE_STILL_FAILS`, failedRecs.every((r) => r.verification.rendered.reasonCode === 'AUDIT_RULE_STILL_FAILS'), failedRecs.map((r) => r.verification.rendered.reasonCode));
  await checkRolledBack(`${name} [automatic rollback]`, r2.res);
  if (withPageCache) pageCache.off();
}

/**
 * A setup outside v1 (AIOSEO, SEOPress, Elementor) or a theme-printed H1: the preview returns steps only, and apply
 * changes nothing (no write, no snapshot, no override, no fix record).
 */
async function runUnsupportedCase({ name, plugin, content, authorId, connection, ids, postMeta = {}, auditIssues = AUDIT_ISSUES, onlyKeys = null, pageMustContain = null, expectStatus = null }) {
  usePlugin(plugin);
  await fetch(bust(`${SITE}/`), { signal: AbortSignal.timeout(180_000) }).then((r) => r.text()).catch(() => {});
  const postId = Number(wp('post', 'create', `--post_title=Odito E2E ${name} ${run}`, '--post_status=publish', `--post_author=${authorId}`, `--post_content=${content}`, '--porcelain'));
  cleanup.push(() => { try { wp('post', 'delete', String(postId), '--force'); } catch { /* gone */ } });
  for (const [k, v] of Object.entries(postMeta)) wp('post', 'meta', 'update', String(postId), k, v);
  const url = wp('post', 'url', String(postId));
  const contentBefore = wp('post', 'get', String(postId), '--field=post_content');
  const htmlBefore = await (await fetch(bust(url))).text();
  if (pageMustContain) check(`${name}: the page really has ${pageMustContain}`, htmlBefore.includes(pageMustContain), null);
  const collect = (input) => collectPageFacts(input, { pageStructure: pageStructureLocal });
  if (process.env.E2E_DUMP) {
    const slug = name.replace(/\W+/g, '_');
    fs.writeFileSync(path.join(process.env.E2E_DUMP, `facts_${slug}.json`), JSON.stringify(await collect({ connection, postId }), null, 1));
    fs.writeFileSync(path.join(process.env.E2E_DUMP, `page_${slug}.html`), htmlBefore);
  }
  const deps = { collect, crawl: async () => ({ runId: `e2e-${run}`, completedAt: new Date(), auditIssues }) };
  const plan = await previewFix({ ...ids, connection, postId }, deps);
  const issues = onlyKeys ? plan.issues.filter((i) => onlyKeys.includes(i.key)) : plan.issues;
  console.log(`  plan: ${JSON.stringify(Object.fromEntries(plan.issues.map((i) => [i.key, i.status])))}`);
  for (const i of issues.filter((x) => x.status === 'manual_required')) console.log(`    steps ${i.key}: ${i.ops.map((o) => o.text).join(' | ').slice(0, 500)}`);
  if (expectStatus) for (const [key, status] of Object.entries(expectStatus)) check(`${name}: ${key} is ${status}`, plan.issues.find((i) => i.key === key)?.status === status, plan.issues.find((i) => i.key === key)?.status);
  check(`${name}: every issue is manual (or already fine)`, issues.length > 0 && issues.every((i) => ['manual_required', 'pass', 'false_positive', 'not_applicable'].includes(i.status)), issues.map((i) => [i.key, i.status]));
  check(`${name}: nothing to write, request or offer`, issues.every((i) => i.ops.every((o) => o.op === 'manual.instruction')), issues.map((i) => [i.key, i.ops.map((o) => o.op)]));
  check(`${name}: each manual issue has clear steps`, issues.filter((i) => i.status === 'manual_required').every((i) => i.ops.length > 0 && i.ops.every((o) => typeof o.text === 'string' && o.text.length > 20)), issues.map((i) => i.ops.map((o) => o.text)));
  const scoped = onlyKeys ? null : plan.issues.filter((i) => i.status === 'manual_required');
  if (scoped) check(`${name}: the reason names the setup`, scoped.every((i) => /This page uses|Odito supports Rank Math|does not edit headings|theme/i.test(i.reasons.join(' '))), scoped.map((i) => i.reasons[0]));
  let refused = null;
  let res = null;
  try {
    const approved = await approvePlan({ planId: plan.id, projectId: ids.projectId, userId: ids.userId, fingerprint: plan.fingerprint });
    res = await applyPlan({ planId: approved.id, projectId: ids.projectId, connection, userId: ids.userId }, deps);
  } catch (e) { refused = e.code; }
  const writes = (res?.records || []).filter((r) => !onlyKeys || onlyKeys.includes(r.target.issueKey));
  check(`${name}: apply writes nothing for these issues`, writes.length === 0, { refused, records: writes.map((r) => r.target.issueKey) });
  if (!onlyKeys) {
    check(`${name}: content unchanged`, wp('post', 'get', String(postId), '--field=post_content') === contentBefore);
    check(`${name}: no Bridge snapshot or schema override`, wpMeta('post', postId, '_odito_fix_snapshots') === null && wpMeta('post', postId, '_odito_schema_overrides') === null);
    check(`${name}: no fix record`, (await WordPressFixRecord.countDocuments({ taskId: ids.taskId })) === 0);
    const htmlAfter = await (await fetch(bust(url))).text();
    check(`${name}: live page has the same structured data`, JSON.stringify(jsonLdNodes(htmlAfter)) === JSON.stringify(jsonLdNodes(htmlBefore)));
  }
}
function wpMeta(kind, id, key) {
  try {
    const raw = wp(kind, 'meta', 'get', String(id), key, '--format=json');
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function main() {
  if (!/odito_test_/.test(process.env.MONGO_URI || '')) throw new Error('set MONGO_URI to a throwaway odito_test_* database');
  console.log(`staging: ${SITE} (run ${run})`);
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  cleanup.push(() => mongoose.connection.close());
  await Promise.all([WordPressFixRecord.init(), AuthorPersonLedger.init(), AuthorSchemaFixPlan.init()]);

  const activeBefore = JSON.parse(wp('plugin', 'list', '--status=active', '--field=name', '--format=json'));
  cleanup.push(() => {
    for (const slug of Object.values(PLUGINS)) {
      try { wp('plugin', activeBefore.includes(slug) ? 'activate' : 'deactivate', slug); } catch { /* keep going */ }
    }
  });

  const permalinkBefore = wp('option', 'get', 'permalink_structure', '--format=json');
  const rewriteBefore = wp('option', 'get', 'rewrite_rules', '--format=json');
  cleanup.push(() => { wp('option', 'update', 'permalink_structure', permalinkBefore, '--format=json'); wp('option', 'update', 'rewrite_rules', rewriteBefore, '--format=json'); });
  wp('option', 'update', 'permalink_structure', '/%postname%/');
  wp('rewrite', 'flush');

  const authorLogin = `odito_e2e_jane_${run}`;
  const authorId = Number(wp('user', 'create', authorLogin, `${authorLogin}@example.test`, '--role=author', '--display_name=Jane Smith', '--porcelain'));
  cleanup.push(() => { try { wp('user', 'delete', String(authorId), '--yes', '--reassign=1'); } catch { /* gone */ } });
  wp('user', 'meta', 'update', String(authorId), 'description', 'Jane leads technical SEO audits for B2B software companies and has run more than 300 site migrations.');
  wp('user', 'meta', 'update', String(authorId), 'odito_job_title', 'Head of Technical SEO');
  wp('user', 'meta', 'update', String(authorId), 'odito_knows_about', JSON.stringify(['Technical SEO', 'Site migrations']));
  // the owner confirmed the author works for the site (the auditor's person rule needs worksFor)
  wp('user', 'meta', 'update', String(authorId), 'odito_works_for_site', '1');

  const adminPw = wp('user', 'application-password', 'create', '1', `odito-authorfix-e2e-${run}`, '--porcelain');
  cleanup.push(() => { for (const p of JSON.parse(wp('user', 'application-password', 'list', '1', '--format=json'))) if (p.name === `odito-authorfix-e2e-${run}`) wp('user', 'application-password', 'delete', '1', p.uuid); });
  startServer();
  await waitForRest();

  const ids = { projectId: new mongoose.Types.ObjectId(), connectionId: new mongoose.Types.ObjectId(), taskId: new mongoose.Types.ObjectId(), userId: new mongoose.Types.ObjectId() };
  const connection = { _id: ids.connectionId, site_url: SITE, username: 'odito_admin', application_password: adminPw };

  const only = (process.env.E2E_CASES || '').split(',').map((x) => x.trim()).filter(Boolean);
  const want = (name) => !only.length || only.some((o) => name.includes(o));
  const task = () => ({ ...ids, taskId: new mongoose.Types.ObjectId() });
  for (const [label, content] of [['gutenberg', GUTENBERG], ['classic', CLASSIC], ['divi', DIVI]]) {
    if (want(`rank_math + ${label}`)) await runCase({ name: `rank_math + ${label}`, plugin: 'rank_math', content, authorId, connection, ids: task(), expect: { person_schema_linked: 'auto_fix' } });
  }
  // Yoast prints an Organization only with a company name AND logo (staging has "company", no name, no logo): set both
  // for this case (WordPress's own logo image as the attachment), then restore the settings and delete the attachment.
  const titles = JSON.parse(wp('option', 'get', 'wpseo_titles', '--format=json'));
  const logoId = Number(wp('media', 'import', path.join(WP, 'wp-admin', 'images', 'w-logo-blue.png'), '--porcelain'));
  cleanup.push(() => { try { wp('post', 'delete', String(logoId), '--force'); } catch { /* gone */ } });
  const logoUrl = wp('eval', `echo wp_get_attachment_url(${logoId});`);
  for (const key of ['company_name', 'company_logo', 'company_logo_id']) {
    const original = titles[key] ?? '';
    cleanup.push(() => wp('option', 'patch', 'update', 'wpseo_titles', key, JSON.stringify(original), '--format=json'));
  }
  wp('option', 'patch', 'update', 'wpseo_titles', 'company_name', 'Odito E2E Co');
  wp('option', 'patch', 'update', 'wpseo_titles', 'company_logo', logoUrl);
  wp('option', 'patch', 'update', 'wpseo_titles', 'company_logo_id', String(logoId), '--format=json');
  for (const [label, content] of [['gutenberg', GUTENBERG], ['classic', CLASSIC], ['divi', DIVI]]) {
    if (want(`yoast + ${label}`)) await runCase({ name: `yoast + ${label}`, plugin: 'yoast', content, authorId, connection, ids: task(), expect: { person_schema_linked: 'auto_fix' } });
  }
  // no SEO plugin: no Organization on the page, so worksFor has nothing to point at -> manual
  for (const [label, content] of [['gutenberg', GUTENBERG], ['classic', CLASSIC], ['divi', DIVI]]) {
    if (want(`no SEO plugin + ${label}`)) await runCase({ name: `no SEO plugin + ${label}`, plugin: 'none', content, authorId, connection, ids: task(), expect: { person_schema_linked: 'manual_required' } });
  }
  // a page cache / CDN Odito cannot purge sits in front of the site: only the verification scrape's bypass sees the fix
  if (want('service page')) await runCase({ name: 'rank_math + service page with Article schema', plugin: 'rank_math', content: CLASSIC, postType: 'page', auditIssues: SERVICE_PAGE_ARTICLE, authorId, connection, ids: task(), expect: { invalid_schema_type: 'auto_fix' } });
  if (want('page cache')) await runCase({ name: 'rank_math + gutenberg behind a page cache', plugin: 'rank_math', content: GUTENBERG, authorId, connection, ids: task(), withPageCache: true });

  // ── outside v1: steps only, nothing changes ──────────────────────────────────────────────────────────────────────
  const HEADINGS = [...AUDIT_ISSUES, { rule_id: 'multiple_h1_tags' }];
  if (want('aioseo')) await runUnsupportedCase({ name: 'AIOSEO + gutenberg (unsupported)', plugin: 'aioseo', content: GUTENBERG, authorId, connection, ids: task(), auditIssues: HEADINGS });
  if (want('seopress')) await runUnsupportedCase({ name: 'SEOPress + gutenberg (unsupported)', plugin: 'seopress', content: GUTENBERG, authorId, connection, ids: task(), auditIssues: HEADINGS });
  if (want('elementor')) await runUnsupportedCase({ name: 'rank_math + Elementor (unsupported)', plugin: 'rank_math', content: GUTENBERG, postMeta: { _elementor_edit_mode: 'builder' }, authorId, connection, ids: task(), auditIssues: HEADINGS });
  if (want('theme h1')) {
    // the theme prints an H1 in the header (a site title as H1), on top of the post title H1
    const muDir = path.join(WP, 'wp-content', 'mu-plugins');
    const madeDir = !fs.existsSync(muDir);
    fs.mkdirSync(muDir, { recursive: true });
    const mu = path.join(muDir, `odito-e2e-header-h1-${run}.php`);
    fs.writeFileSync(mu, "<?php\nadd_action( 'wp_body_open', function () { echo '<header class=\"odito-e2e-site-header\"><h1 class=\"site-title\">Odito Staging Blog</h1></header>'; } );\n");
    cleanup.push(() => { fs.rmSync(mu, { force: true }); if (madeDir) fs.rmSync(muDir, { recursive: true, force: true }); });
    await runUnsupportedCase({ name: 'theme-header H1 (unsupported)', plugin: 'rank_math', content: GUTENBERG, authorId, connection, ids: task(), auditIssues: [{ rule_id: 'multiple_h1_tags' }], onlyKeys: ['multiple_h1_tags'], pageMustContain: 'odito-e2e-site-header', expectStatus: { multiple_h1_tags: 'manual_required' } });
    fs.rmSync(mu, { force: true });
  }

  const ledger = await AuthorPersonLedger.find({ connectionId: ids.connectionId }).lean();
  check('Person ledger: no field left referenced after every rollback', ledger.every((l) => Object.values(l.fields || {}).every((f) => !f.refs?.length)), ledger);
  let personMeta = '';
  try { personMeta = wp('user', 'meta', 'get', String(authorId), '_odito_person_overrides'); } catch { /* wp-cli exits non-zero when the meta does not exist */ }
  check('Person overrides removed from WordPress after the last rollback', personMeta === '', personMeta);
}

try {
  await main();
} catch (e) {
  check('no exception', false, `${e.name}: ${e.message}\n${e.stack?.split('\n').slice(1, 4).join('\n')}`);
} finally {
  for (const fn of cleanup.reverse()) { try { await fn(); } catch { /* best effort */ } }
  console.log(`\n${results.pass} passed, ${results.fail} failed`);
  process.exitCode = results.fail ? 1 : 0;
}
