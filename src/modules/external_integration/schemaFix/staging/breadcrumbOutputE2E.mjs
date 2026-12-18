/**
 * STAGING-ONLY end-to-end check of Odito's own site-wide BreadcrumbList (Bridge 1.11.0) against the REAL local WordPress
 * (../.tools, Rank Math active, its breadcrumbs OFF) and a throwaway local MongoDB database for the agent change records.
 *
 *   node src/modules/external_integration/schemaFix/staging/breadcrumbOutputE2E.mjs      (from odito_backend/)
 *
 * It creates and afterwards deletes its own pages, post, categories and application password, sets the site's front/posts
 * page for the run and restores every option it touched. Nothing here talks to a customer site.
 *
 *   A. trail builder (PHP, real WordPress): nested page, post with category, posts page, category archive, front page
 *   B. preview of the 5 flagged pages: ready, one site-wide proposal with the exact trail per page; nothing written
 *   C. propose -> approve -> execute through the REAL change service: every page verified with exactly ONE BreadcrumbList
 *      (valid schema.org: @context, ListItem, positions 1..n, absolute same-site URLs) in Rank Math's graph; change log row
 *   D. again: "already present", and still exactly one BreadcrumbList per page (no duplicates)
 *   E. undo -> the pages have no BreadcrumbList again
 *   F. a theme prints a second BreadcrumbList on one page (a must-use plugin of this test) -> the preview says conflict;
 *      forced through anyway -> verification fails on that page -> the switch is turned back off automatically
 *   G. Rank Math's own breadcrumbs ON -> "already present" (Rank Math), and Odito's output stays silent
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import * as cheerio from 'cheerio';

import AgentChange from '../../../agent/model/AgentChange.js';
import { createChangeService } from '../../../agent/service/changeService.js';
import { createBreadcrumbSchemaWriter } from '../../../agent/tools/writers/breadcrumbSchemaWriter.js';
import { previewBreadcrumbFix, defaultBreadcrumbDeps } from '../../../agent/tools/definitions/breadcrumbTools.js';
import oditoSeoBridgeService from '../../service/oditoSeoBridgeService.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..', '..', '..', '..');
const PHP = path.join(ROOT, '.tools', 'php', 'php.exe');
const WPCLI = path.join(ROOT, '.tools', 'wp-cli.phar');
const WP = path.join(ROOT, '.tools', 'wordpress');
const SITE = 'http://localhost:8899';
const RM_OPT = 'rank-math-options-general';
const run = Date.now().toString(36);
const results = { pass: 0, fail: 0 };
const cleanup = [];

const check = (label, ok, detail = '') => { results[ok ? 'pass' : 'fail'] += 1; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 600)}`}`); };
const wp = (...args) => execFileSync(PHP, [WPCLI, `--path=${WP}`, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const opt = (name) => { try { return wp('option', 'get', name); } catch { return null; } };
const restoreOpt = (name, value) => (value === null ? wp('option', 'delete', name) : wp('option', 'update', name, value));
const setRankMathBreadcrumbs = (v) => { const o = JSON.parse(wp('option', 'get', RM_OPT, '--format=json')); o.breadcrumbs = v; wp('option', 'update', RM_OPT, JSON.stringify(o), '--format=json'); };
const noSlash = (u) => String(u).replace(/\/+$/, '');

function startServer() {
  const router = path.join(os.tmpdir(), `odito_bco_e2e_router_${run}.php`);
  fs.writeFileSync(router, `<?php
$root = $_SERVER['DOCUMENT_ROOT'];
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path !== '/' && is_file($root . $path)) { return false; }
$_SERVER['SCRIPT_NAME'] = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = $root . '/index.php';
define('RANK_MATH_REGISTRATION_SKIP', true);
require $root . '/index.php';
`);
  cleanup.push(() => fs.rmSync(router, { force: true }));
  const server = spawn(PHP, ['-S', 'localhost:8899', '-t', WP, router], { stdio: 'ignore' });
  cleanup.push(() => server.kill());
}
async function waitForRest() {
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${SITE}/wp-json/`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('the staging server did not start');
}

/** Every BreadcrumbList on the live page (any script, any @graph), cache-busted. */
async function liveLists(url) {
  const html = await (await fetch(`${url}${url.includes('?') ? '&' : '?'}nocache=${Date.now()}`)).text();
  const $ = cheerio.load(html);
  const out = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if ([].concat(v['@type']).includes('BreadcrumbList')) out.push(v); for (const k of Object.keys(v)) if (typeof v[k] === 'object') walk(v[k]); } };
  $('script[type="application/ld+json"]').each((_, el) => { try { const v = JSON.parse($(el).contents().text()); walk(v); if (!v['@context'] && !$(el).attr('class')) out.contextMissing = true; } catch { out.parseError = true; } });
  return out;
}
/** Google's Rich Results rules for BreadcrumbList: ListItems, positions 1..n, a name each, absolute item URLs (the last may omit). */
function richResultsValid(list) {
  const items = list?.itemListElement;
  if (!Array.isArray(items) || items.length < 2) return 'fewer than two items';
  for (const [i, it] of items.entries()) {
    if (it['@type'] !== 'ListItem') return `item ${i + 1} is not a ListItem`;
    if (Number(it.position) !== i + 1) return `position ${it.position} at ${i + 1}`;
    if (!it.name && !it.item?.name) return `item ${i + 1} has no name`;
    const url = typeof it.item === 'string' ? it.item : it.item?.['@id'];
    if (i < items.length - 1 && !/^https?:\/\//.test(url || '')) return `item ${i + 1} has no absolute URL`;
  }
  return null;
}
const trailOf = (list) => (list?.itemListElement || []).map((i) => i.name || i.item?.name).join(' › ');

async function main() {
  console.log(`staging: ${SITE} (run ${run})`);
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: `odito_test_bc_e2e_${crypto.randomBytes(3).toString('hex')}`, serverSelectionTimeoutMS: 3000 });
  cleanup.push(async () => { await mongoose.connection.dropDatabase().catch(() => {}); await mongoose.connection.close(); });
  await AgentChange.syncIndexes();

  // ── fixture: options first (restored at the end), then content ──
  const saved = Object.fromEntries(['show_on_front', 'page_on_front', 'page_for_posts', RM_OPT, 'odito_seo_bridge_breadcrumbs'].map((n) => [n, n === RM_OPT ? wp('option', 'get', RM_OPT, '--format=json') : opt(n)]));
  cleanup.push(() => { for (const [n, v] of Object.entries(saved)) { try { if (n === RM_OPT) wp('option', 'update', RM_OPT, v, '--format=json'); else restoreOpt(n, v); } catch { /* best effort */ } } });
  setRankMathBreadcrumbs('off');
  try { wp('option', 'delete', 'odito_seo_bridge_breadcrumbs'); } catch { /* not set */ }

  const ids = [];
  const page = (title, extra = []) => { const id = wp('post', 'create', '--post_type=page', '--post_status=publish', `--post_title=${title}`, ...extra, '--porcelain'); ids.push(id); return id; };
  cleanup.push(() => { for (const id of ids) { try { wp('post', 'delete', id, '--force'); } catch { /* gone */ } } });
  const homeId = page(`Home ${run}`); const blogId = page(`Blog ${run}`);
  const servicesId = page(`Services ${run}`);
  const blockchainId = page(`Blockchain ${run}`); const aiId = page(`AI Automation ${run}`);
  const itId = page(`IT Consulting ${run}`, [`--post_parent=${servicesId}`]); const seoId = page(`SEO Services ${run}`, [`--post_parent=${servicesId}`]);
  wp('option', 'update', 'show_on_front', 'page'); wp('option', 'update', 'page_on_front', homeId); wp('option', 'update', 'page_for_posts', blogId);
  const learn = wp('term', 'create', 'category', `Learn ${run}`, '--porcelain');
  const guides = wp('term', 'create', 'category', `Guides ${run}`, `--parent=${learn}`, '--porcelain');
  cleanup.push(() => { for (const t of [guides, learn]) { try { wp('term', 'delete', 'category', t); } catch { /* gone */ } } });
  const postId = wp('post', 'create', '--post_type=post', '--post_status=publish', `--post_title=Post ${run}`, `--post_category=${guides}`, '--porcelain'); ids.push(postId);
  const url = (id) => wp('post', 'get', id, '--field=url');
  const flagged = [blockchainId, blogId, aiId, itId, seoId].map(url);
  const [blockchainUrl, blogUrl, , itUrl] = flagged;

  const pw = wp('user', 'application-password', 'create', '1', `odito-bco-e2e-${run}`, '--porcelain');
  cleanup.push(() => { for (const p of JSON.parse(wp('user', 'application-password', 'list', '1', '--format=json'))) if (p.name === `odito-bco-e2e-${run}`) wp('user', 'application-password', 'delete', '1', p.uuid); });
  startServer();
  await waitForRest();

  console.log('A. trail builder (PHP, real WordPress)');
  const php = (target) => JSON.parse(wp('eval', `echo wp_json_encode(array_map(function($i){return $i['name'];}, \\Odito\\SeoBridge\\Breadcrumbs::build(${target})));`));
  check('nested page: Home › Services › IT Consulting', JSON.stringify(php(`\\Odito\\SeoBridge\\Breadcrumbs::target_for_url('${itUrl}')`)) === JSON.stringify(['Home', `Services ${run}`, `IT Consulting ${run}`]));
  check('post with a category: Home › Blog › Learn › Guides › Post (posts page, parent category, primary category)', JSON.stringify(php(`array('kind'=>'post','object'=>get_post(${postId}))`)) === JSON.stringify(['Home', `Blog ${run}`, `Learn ${run}`, `Guides ${run}`, `Post ${run}`]));
  check('posts page: Home › Blog', JSON.stringify(php(`\\Odito\\SeoBridge\\Breadcrumbs::target_for_url('${blogUrl}')`)) === JSON.stringify(['Home', `Blog ${run}`]));
  const catUrl = wp('eval', `echo get_term_link(${guides}, 'category');`);
  check('category archive: Home › Learn › Guides', JSON.stringify(php(`\\Odito\\SeoBridge\\Breadcrumbs::target_for_url('${catUrl}')`)) === JSON.stringify(['Home', `Learn ${run}`, `Guides ${run}`]), catUrl);
  check('front page: no trail', JSON.stringify(php(`\\Odito\\SeoBridge\\Breadcrumbs::target_for_url('${SITE}/')`)) === '[]');
  check('the switch is OFF by default: no page prints a BreadcrumbList', (await Promise.all(flagged.map(liveLists))).every((l) => l.length === 0));

  // ── the backend against this site ──
  const connection = { _id: new mongoose.Types.ObjectId(), site_url: SITE, username: 'odito_admin', application_password: pw };
  const status = await oditoSeoBridgeService.getBridgeStatus(connection);
  const siteCtx = { projectId: 'p', connection, bridge: { installed: !!status.installed, version: status.bridgeVersion || null } };
  const projectId = new mongoose.Types.ObjectId();
  const deps = (over = {}) => ({ ...defaultBreadcrumbDeps, affectedPages: async () => flagged, site: async () => siteCtx, ...over });
  const svc = createChangeService({ writers: { breadcrumb_schema: createBreadcrumbSchemaWriter() }, siteContext: async () => siteCtx, holder: 'e2e', log: { info() {}, warn() {} } });
  const user = new mongoose.Types.ObjectId();
  const proposeFrom = async (plan) => (await svc.propose({ projectId, tool: 'breadcrumb_schema', target: { scope: 'site' }, after: { enabled: true, pages: plan.pages.filter((p) => p.status === 'will_add').map((p) => ({ url: p.url, postId: p.postId, trail: p.trail })) }, reason: 'Adds breadcrumb schema to the flagged pages.', proposedBy: { kind: 'test' } })).change;

  console.log('B. preview: one site-wide fix, the exact trail per page, nothing written');
  check('the Bridge reports 1.11.0', siteCtx.bridge.version === '1.11.0', siteCtx.bridge.version);
  const plan = await previewBreadcrumbFix({ projectId }, {}, deps());
  check('ready: all 5 flagged pages get a trail', plan.status === 'ready' && plan.counts.will_add === 5, JSON.stringify({ s: plan.status, c: plan.counts, p: plan.pages.map((p) => [p.url, p.status, p.reason]) }));
  check('the plan explains why Odito\'s output and not Rank Math\'s setting', /Rank Math is installed with its breadcrumbs off/.test(plan.choice || ''), plan.choice);
  const itPlan = plan.pages.find((p) => noSlash(p.url) === noSlash(itUrl));
  check('preview trail for the nested page is Home › Services › IT Consulting', itPlan?.trail.map((i) => i.name).join(' › ') === `Home › Services ${run} › IT Consulting ${run}`, JSON.stringify(itPlan?.trail));
  check('nothing was written by the preview', opt('odito_seo_bridge_breadcrumbs') === null);

  console.log('C. propose -> approve -> execute (real change service): verified on every page');
  const change = await proposeFrom(plan);
  check('ONE proposal for the whole site (target site, 5 pages)', change.target.type === 'site' && change.after.pages.length === 5);
  await svc.approve({ projectId, changeId: change._id, userId: user });
  const done = await svc.execute({ projectId, changeId: change._id, userId: user });
  check('the change is verified (every page proven by the writer)', done.status === 'verified' && done.verification.live.ok === true, JSON.stringify({ s: done.status, f: done.verification?.live?.failed, e: done.error }));
  check('INDEPENDENT: WP-CLI sees the switch on', opt('odito_seo_bridge_breadcrumbs') === '1');
  const after = await Promise.all(flagged.map(liveLists));
  check('INDEPENDENT: every page prints exactly ONE BreadcrumbList', after.every((l) => l.length === 1), JSON.stringify(after.map((l) => l.length)));
  check('INDEPENDENT: every list is valid for Google\'s Rich Results (ListItem, positions 1..n, names, absolute URLs)', after.every((l) => richResultsValid(l[0]) === null), after.map((l) => richResultsValid(l[0])).join(' | '));
  check('INDEPENDENT: it sits inside Rank Math\'s graph (no second script)', await (async () => { const html = await (await fetch(`${blockchainUrl}?x=${Date.now()}`)).text(); return /class="rank-math-schema[^"]*"[^>]*>[^<]*BreadcrumbList/.test(html) && !html.includes('odito-breadcrumb-schema'); })());
  check('the nested page shows Home › Services › IT Consulting', trailOf(after[3][0]) === `Home › Services ${run} › IT Consulting ${run}`, trailOf(after[3][0]));
  check('the change log has the full history', done.history.map((h) => h.status).join(',') === 'proposed,approved,executing,verified');

  console.log('D. again: already present, no duplicates');
  const again = await previewBreadcrumbFix({ projectId }, {}, deps());
  check('a second check says the switch is already on (nothing to approve)', again.status === 'already_on', again.status);
  check('and no page has two lists', (await Promise.all(flagged.map(liveLists))).every((l) => l.length === 1));

  console.log('E. undo');
  const undone = await svc.undo({ projectId, changeId: change._id, userId: user });
  check('undo: rolled_back, confirmed on the pages', undone.status === 'rolled_back' && undone.rollback.ok === true, JSON.stringify(undone.rollback));
  check('INDEPENDENT: no page prints a BreadcrumbList again', (await Promise.all(flagged.map(liveLists))).every((l) => l.length === 0));

  console.log('F. a theme prints its own BreadcrumbList on one page');
  const mu = path.join(WP, 'wp-content', 'mu-plugins'); fs.mkdirSync(mu, { recursive: true });
  const muFile = path.join(mu, `odito-e2e-theme-crumbs-${run}.php`);
  fs.writeFileSync(muFile, `<?php
add_action('wp_footer', function () {
  if (!get_option('odito_e2e_theme_crumbs') || !is_page(${blockchainId})) return;
  echo '<script type="application/ld+json">' . wp_json_encode(array('@context' => 'https://schema.org', '@type' => 'BreadcrumbList', 'itemListElement' => array(
    array('@type' => 'ListItem', 'position' => 1, 'name' => 'Start', 'item' => home_url('/')),
    array('@type' => 'ListItem', 'position' => 2, 'name' => 'Chain', 'item' => get_permalink(${blockchainId}))))) . '</script>';
});
`);
  cleanup.push(() => { fs.rmSync(muFile, { force: true }); try { wp('option', 'delete', 'odito_e2e_theme_crumbs'); } catch { /* gone */ } });
  wp('option', 'update', 'odito_e2e_theme_crumbs', '1');
  const conflicted = await previewBreadcrumbFix({ projectId }, {}, deps());
  check('the preview refuses: conflict on /blockchain (printed outside any SEO plugin graph)', conflicted.status === 'conflict' && conflicted.pages.find((p) => noSlash(p.url) === noSlash(blockchainUrl))?.status === 'theme_conflict', conflicted.status);
  // Forced anyway with the earlier trails: the writer must catch it on the live page and undo by itself.
  const forced = await proposeFrom(plan);
  await svc.approve({ projectId, changeId: forced._id, userId: user });
  const auto = await svc.execute({ projectId, changeId: forced._id, userId: user });
  check('verification failed on /blockchain -> turned back off automatically (AUTO_ROLLBACK)', auto.status === 'rolled_back' && auto.history.some((h) => h.code === 'AUTO_ROLLBACK') && auto.verification.live.failed.some((f) => noSlash(f.url) === noSlash(blockchainUrl)), JSON.stringify({ s: auto.status, f: auto.verification?.live?.failed, h: auto.history.map((h) => [h.status, h.code]) }));
  check('the failing page and the reason are recorded', /2 BreadcrumbList entities/.test(auto.verification.live.failed[0]?.reasons?.join(' ') || ''), JSON.stringify(auto.verification.live.failed));
  check('INDEPENDENT: WP-CLI sees the switch off again', opt('odito_seo_bridge_breadcrumbs') === null);
  wp('option', 'delete', 'odito_e2e_theme_crumbs');

  console.log('G. Rank Math\'s own breadcrumbs ON');
  setRankMathBreadcrumbs('on');
  const rm = await previewBreadcrumbFix({ projectId }, {}, deps());
  const notBlog = rm.pages.filter((p) => noSlash(p.url) !== noSlash(blogUrl));
  check('the 4 ordinary pages: already present (Rank Math outputs a valid BreadcrumbList)', notBlog.length === 4 && notBlog.every((p) => p.status === 'already_present' && /Rank Math/.test(p.reason)), JSON.stringify(rm.pages.map((p) => [p.status, p.reason])));
  // Rank Math's own trail on the posts page is just "Home": Odito never adds a second list next to it, so nothing is proposed.
  const blogRm = rm.pages.find((p) => noSlash(p.url) === noSlash(blogUrl));
  check('the posts page: Rank Math\'s list is broken (Home only) -> "fix it in Rank Math", and the whole plan proposes nothing', blogRm?.status === 'plugin_invalid' && /fix it in Rank Math/.test(blogRm.reason) && rm.status === 'nothing_to_do', JSON.stringify({ s: rm.status, b: blogRm }));
  wp('option', 'update', 'odito_seo_bridge_breadcrumbs', '1');
  const both = await Promise.all(flagged.map(liveLists));
  check('with BOTH on, Odito stays silent: still exactly one BreadcrumbList per page (Rank Math\'s)', both.every((l) => l.length === 1 && !String(l[0]['@id'] || '').endsWith('#odito-breadcrumb')), JSON.stringify(both.map((l) => l.map((x) => x['@id']))));
  wp('option', 'delete', 'odito_seo_bridge_breadcrumbs');
}

try {
  await main();
} catch (error) {
  check('no unexpected error', false, error?.stack || String(error));
} finally {
  for (const fn of cleanup.reverse()) { try { await fn(); } catch { /* best effort */ } }
  console.log(`\n${results.pass} passed, ${results.fail} failed`);
  process.exit(results.fail ? 1 : 0);
}
