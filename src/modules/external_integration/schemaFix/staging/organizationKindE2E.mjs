/**
 * End-to-end check of the guided Organization fix on a REAL local WordPress (.tools/wordpress, Rank Math, Odito SEO Bridge
 * 1.12.0), with Rank Math set to Person: the audit's own detection (python scraper/shared/organization_entities.py, run on
 * the real HTML), the Organization planner, the real agent change service + writer, the real Bridge. Nothing is mocked.
 *
 *   A. detection + audit rule on the live home page: "missing", "No Organization schema (Rank Math is set to Person)"
 *   B. plan: held back until the owner says "company"; then Company + Local SEO + the typed address, in that order
 *   C. propose -> approve -> execute: verified (exactly ONE Organization, by Rank Math, with the address, on 2 pages)
 *   D. run again: detection "ok", nothing to change, no duplicate entity
 *   E. undo: back to Person, Local SEO off, no address
 *   F. a theme also prints an Organization: verification fails -> every setting put back (AUTO_ROLLBACK)
 *
 * Run from odito_backend/:
 *   MONGO_URI=mongodb://127.0.0.1:27017 WORDPRESS_ALLOW_PRIVATE_HOSTS=true NODE_ENV=development \
 *     node src/modules/external_integration/schemaFix/staging/organizationKindE2E.mjs
 * Writes only to the local staging WordPress (every option restored at the end) and to a throwaway odito_test_* database.
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

import AgentChange from '../../../agent/model/AgentChange.js';
import { createChangeService } from '../../../agent/service/changeService.js';
import { createOrganizationSchemaWriter } from '../../../agent/tools/writers/organizationSchemaWriter.js';
import { planOrganizationFix } from '../organizationFixPlan.js';
import { addressToWire } from '../../../schema-evidence/organization/organizationAddress.js';
import oditoSeoBridgeService from '../../service/oditoSeoBridgeService.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..', '..', '..', '..');
const PHP = path.join(ROOT, '.tools', 'php', 'php.exe');
const WPCLI = path.join(ROOT, '.tools', 'wp-cli.phar');
const WP = path.join(ROOT, '.tools', 'wordpress');
const PY = path.join(ROOT, 'python_workers', '.venv', 'Scripts', 'python.exe');
const PYDIR = path.join(ROOT, 'python_workers');
const SITE = 'http://localhost:8899';
const TITLES = 'rank-math-options-titles';
const MODULES = 'rank_math_modules';
const run = Date.now().toString(36);
const results = { pass: 0, fail: 0 };
const cleanup = [];
const ADDRESS = { streetAddress: '12 MG Road', addressLocality: 'Ahmedabad', addressRegion: 'Gujarat', postalCode: '380009', addressCountry: 'IN' };

const check = (label, ok, detail = '') => { results[ok ? 'pass' : 'fail'] += 1; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : `  -> ${String(detail).slice(0, 700)}`}`); };
const wp = (...args) => execFileSync(PHP, [WPCLI, `--path=${WP}`, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const getJson = (name) => { try { return JSON.parse(wp('option', 'get', name, '--format=json')); } catch { return null; } };
const setJson = (name, value) => wp('option', 'update', name, JSON.stringify(value), '--format=json');

/** The audit's detection (and, with audit=true, the OrganizationSchemaRule's message) on this HTML: the python function itself. */
const PY_SNIPPET = `
import sys, json
sys.path.insert(0, ${JSON.stringify(PYDIR)})
from scraper.shared.organization_entities import detect_organization_entities
html = sys.stdin.read()
out = detect_organization_entities(html)
if sys.argv[1] == "audit":
    from bs4 import BeautifulSoup
    from scraper.shared.schema import extract_structured_data
    from scraper.workers.seo.page_analysis.rules.categories.schema_rules import OrganizationSchemaRule
    seo = {}
    extract_structured_data(BeautifulSoup(html, "lxml"), seo)
    issues = OrganizationSchemaRule().evaluate({"url": sys.argv[2], "page_type": "homepage", "structured_data": seo["structured_data"], "organization_entities": out}, "64b7f3a2c9e77a0012345678", "64b7f3a2c9e77a0012345679", sys.argv[2])
    out = {"detection": out, "messages": [i["issue_message"] for i in issues]}
print(json.dumps(out, default=str))
`;
const python = (html, mode = 'detect', url = '') => JSON.parse(execFileSync(PY, ['-c', PY_SNIPPET, mode, url], { input: html, encoding: 'utf8', cwd: PYDIR, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 20 * 1024 * 1024 }).trim().split('\n').at(-1));
const html = async (url) => (await fetch(`${url}${url.includes('?') ? '&' : '?'}odito_verify=${Date.now()}`)).text();
/** Same shape as /api/organization-entities: one entry per page. */
const detect = async (urls) => Promise.all(urls.map(async (url) => ({ url, ok: true, ...python(await html(url)) })));

function startServer() {
  const router = path.join(os.tmpdir(), `odito_org_e2e_router_${run}.php`);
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

/** Minimal verified evidence for the planner: the crawl-based evidence needs a crawled project, which this site is not. */
const evidence = () => ({ organization: { intent: { intent: 'organization_schema', action: 'generate', type: 'Organization', types: ['Organization'], facts: {} }, name: {}, logo: {} } });

async function main() {
  console.log(`staging: ${SITE} (run ${run})`);
  // The plugin under test (1.12.0) into the staging WordPress.
  const src = path.join(ROOT, 'odito-seo-bridge'); const dst = path.join(WP, 'wp-content', 'plugins', 'odito-seo-bridge');
  for (const f of ['odito-seo-bridge.php', 'readme.txt', 'includes/class-rest-controller.php', 'includes/class-security.php', 'includes/Providers/RankMathProvider.php']) fs.copyFileSync(path.join(src, f), path.join(dst, f));

  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: `odito_test_org_e2e_${crypto.randomBytes(3).toString('hex')}`, serverSelectionTimeoutMS: 3000 });
  cleanup.push(async () => { await mongoose.connection.dropDatabase().catch(() => {}); await mongoose.connection.close(); });
  await AgentChange.syncIndexes();

  // ── fixture: Rank Math as a PERSON, Local SEO off, no address (restored at the end) ──
  const savedTitles = getJson(TITLES); const savedModules = getJson(MODULES);
  cleanup.push(() => { try { setJson(TITLES, savedTitles || {}); setJson(MODULES, savedModules || []); } catch { /* best effort */ } });
  const person = () => {
    setJson(TITLES, { ...(savedTitles || {}), knowledgegraph_type: 'person', knowledgegraph_name: `Odito E2E ${run}`, local_address: [], local_business_type: '' });
    setJson(MODULES, (savedModules || []).filter((m) => m !== 'local-seo'));
  };
  person();
  const pageId = wp('post', 'create', '--post_type=page', '--post_status=publish', `--post_title=Team ${run}`, '--porcelain');
  cleanup.push(() => { try { wp('post', 'delete', pageId, '--force'); } catch { /* gone */ } });
  const teamUrl = wp('post', 'get', pageId, '--field=url');
  const pw = wp('user', 'application-password', 'create', '1', `odito-org-e2e-${run}`, '--porcelain');
  cleanup.push(() => { for (const p of JSON.parse(wp('user', 'application-password', 'list', '1', '--format=json'))) if (p.name === `odito-org-e2e-${run}`) wp('user', 'application-password', 'delete', '1', p.uuid); });
  startServer();
  await waitForRest();

  const connection = { _id: new mongoose.Types.ObjectId(), site_url: SITE, username: 'odito_admin', application_password: pw };
  const status = await oditoSeoBridgeService.getBridgeStatus(connection);
  const projectId = new mongoose.Types.ObjectId();
  const siteCtx = { projectId: String(projectId), connection, bridge: { installed: !!status.installed, version: status.bridgeVersion || null } };
  const capabilities = { organizationAddressSupported: !!status.organizationAddressSupported, organizationKindSupported: !!status.organizationKindSupported };
  const writer = createOrganizationSchemaWriter({ detect });
  const svc = createChangeService({ writers: { organization_schema: writer }, siteContext: async () => siteCtx, holder: 'e2e', log: { info() {}, warn() {} } });
  const user = new mongoose.Types.ObjectId();
  const planNow = async (guided) => {
    const [live] = await detect([`${SITE}/`]);
    const schema = await oditoSeoBridgeService.getSiteSchema(connection);
    return { plan: planOrganizationFix({ evidence: evidence(), site: schema.organization, provider: status.provider, capabilities, context: { liveEntities: live, guided } }), live, schema };
  };
  const proposeFrom = async (plan) => {
    const values = Object.fromEntries(plan.changes.map((c) => [c.field, c.after]));
    return (await svc.propose({ projectId, tool: 'organization_schema', target: { scope: 'site' }, after: { values, confirmAddress: ADDRESS, identityChange: values.kind === 'company', pages: [teamUrl] }, reason: 'Turns the site into a company with its business address.', proposedBy: { kind: 'test' } })).change;
  };

  console.log('A. the audit and the agent read the live home page with ONE function');
  check('the Bridge reports 1.12.0 with organization_kind', status.bridgeVersion === '1.12.0' && capabilities.organizationKindSupported, JSON.stringify({ v: status.bridgeVersion, ...capabilities }));
  const audit = python(await html(`${SITE}/`), 'audit', `${SITE}/`);
  check('detection: no Organization entity, Rank Math prints a Person', audit.detection.status === 'missing' && audit.detection.seo_plugin_person === 'rank_math', JSON.stringify({ s: audit.detection.status, p: audit.detection.persons }));
  check('audit message: "No Organization schema (Rank Math is set to Person)"', audit.messages.includes('No Organization schema (Rank Math is set to Person)'), JSON.stringify(audit.messages));

  console.log('B. plan: asks first, never assumes Company');
  const ask = (await planNow({})).plan;
  check('without the owner\'s yes: COMPANY_CONFIRMATION_REQUIRED, nothing to write', ask.code === 'COMPANY_CONFIRMATION_REQUIRED' && ask.changes.length === 0, `${ask.status} ${ask.code}`);
  const { plan } = await planNow({ company: true, address: ADDRESS });
  check('with "yes, a company" + the typed address: Company, Local SEO on, address (in that order)', plan.status === 'ready' && plan.changes.map((c) => c.field).join(',') === 'kind,localSeo,address', JSON.stringify({ s: plan.status, c: plan.code, m: plan.message, ch: plan.changes.map((c) => c.field), b: plan.blocked }));

  console.log('C. propose -> approve -> execute (real change service, real Bridge)');
  const change = await proposeFrom(plan);
  check('nothing written at propose', getJson(TITLES).knowledgegraph_type === 'person');
  await svc.approve({ projectId, changeId: change._id, userId: user });
  const done = await svc.execute({ projectId, changeId: change._id, userId: user });
  check('verified on the home page and /team', done.status === 'verified', JSON.stringify({ s: done.status, v: done.verification?.live, e: done.error }));
  const t = getJson(TITLES); const mods = getJson(MODULES);
  check('INDEPENDENT (WP-CLI): Company, Local SEO on, the address stored', t.knowledgegraph_type === 'company' && mods.includes('local-seo') && t.local_address?.streetAddress === ADDRESS.streetAddress, JSON.stringify({ k: t.knowledgegraph_type, m: mods, a: t.local_address }));
  for (const url of [`${SITE}/`, teamUrl]) {
    const d = python(await html(url));
    check(`INDEPENDENT (python detection): ${url.replace(SITE, '') || '/'} shows exactly ONE Organization, by Rank Math, with the address`, d.organizations.length === 1 && d.primary.sources.join() === 'rank_math' && d.primary.values.address?.streetAddress === ADDRESS.streetAddress, JSON.stringify({ n: d.organizations.length, p: d.primary }));
  }
  check('the change log has the full history', done.history.map((h) => h.status).join(',') === 'proposed,approved,executing,verified', done.history.map((h) => h.status).join(','));

  console.log('D. run again: ok, nothing to change, no duplicates');
  const audit2 = python(await html(`${SITE}/`), 'audit', `${SITE}/`);
  // The staging site has no logo configured, so the audit still (correctly) asks for one; the address finding is gone.
  check('detection: exactly one Organization, the address no longer missing, no "No Organization" finding', audit2.detection.organizations.length === 1 && !audit2.detection.missing_recommended.includes('address') && !audit2.messages.some((m) => /address|No Organization/.test(m)), JSON.stringify({ s: audit2.detection.status, miss: audit2.detection.missing_recommended, m: audit2.messages }));
  const again = (await planNow({ company: true, address: ADDRESS })).plan;
  check('the plan has nothing to change', again.status === 'nothing_to_change' && again.changes.length === 0, `${again.status} ${again.code} ${again.changes.map((c) => c.field)}`);

  console.log('E. undo');
  const undone = await svc.undo({ projectId, changeId: change._id, userId: user });
  const t2 = getJson(TITLES);
  check('undo: rolled back to Person, Local SEO off, no address', undone.status === 'rolled_back' && t2.knowledgegraph_type === 'person' && !getJson(MODULES).includes('local-seo') && !t2.local_address?.streetAddress, JSON.stringify({ s: undone.status, k: t2.knowledgegraph_type, a: t2.local_address }));

  console.log('F. a theme also prints an Organization -> verification fails, every setting put back');
  const mu = path.join(WP, 'wp-content', 'mu-plugins'); fs.mkdirSync(mu, { recursive: true });
  const muFile = path.join(mu, `odito-e2e-theme-org-${run}.php`);
  fs.writeFileSync(muFile, `<?php
add_action('wp_head', function () { if (is_front_page()) echo '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","@id":"${SITE}/#theme-org","name":"Theme Org","url":"${SITE}/"}</script>'; });
`);
  cleanup.push(() => fs.rmSync(muFile, { force: true }));
  person();
  const change2 = await proposeFrom(plan);
  await svc.approve({ projectId, changeId: change2._id, userId: user });
  const failed = await svc.execute({ projectId, changeId: change2._id, userId: user });
  check('verification failed -> AUTO_ROLLBACK', failed.status === 'rolled_back' && failed.history.at(-1).code === 'AUTO_ROLLBACK', JSON.stringify({ s: failed.status, h: failed.history.map((h) => [h.status, h.code]) }));
  check('the reason names the page and the two entities', /shows 2 Organization entities/.test((failed.verification?.live?.reasons || []).join(' ')), JSON.stringify(failed.verification?.live?.reasons));
  const t3 = getJson(TITLES);
  check('INDEPENDENT (WP-CLI): Person again, Local SEO off, no address', t3.knowledgegraph_type === 'person' && !getJson(MODULES).includes('local-seo') && !t3.local_address?.streetAddress, JSON.stringify({ k: t3.knowledgegraph_type, a: t3.local_address }));
  const theme = (await planNow({ company: true, address: ADDRESS })).plan;
  check('and a new plan now refuses: the entity is printed by the theme (manual steps)', theme.code === 'ORGANIZATION_SOURCE_OTHER' && theme.manual.length > 0, `${theme.code} ${theme.message}`);

  console.log('G. naxonify: a header snippet prints the SAME @id as Rank Math (<home>/#organization) -> one entity, completed through Rank Math');
  fs.writeFileSync(muFile, `<?php
add_action('wp_head', function () { echo '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"ProfessionalService","@id":"${SITE}/#organization","name":"Odito E2E ${run}","url":"${SITE}/"}]}</script>'; }, 20);
`);
  person();
  const g = (await planNow({ company: true, address: ADDRESS })).plan;
  check('the plan is ready (not "printed by your theme"): Company, Local SEO, address, with the same-entity note', g.status === 'ready' && g.changes.map((c) => c.field).join(',') === 'kind,localSeo,address' && /same @id/.test(g.sharedWith?.note || ''), JSON.stringify({ s: g.status, c: g.code, m: g.message, ch: g.changes.map((c) => c.field) }));
  const change3 = await proposeFrom(g);
  await svc.approve({ projectId, changeId: change3._id, userId: user });
  const merged = await svc.execute({ projectId, changeId: change3._id, userId: user });
  check('verified: home shows ONE Organization (Rank Math + the snippet), with the address; /team shows the snippet copy only', merged.status === 'verified', JSON.stringify({ s: merged.status, v: merged.verification?.live, h: merged.history.map((h) => [h.status, h.code]) }));
  const dh = python(await html(`${SITE}/`));
  check('INDEPENDENT (python detection): one entity, both sources, address shown', dh.organizations.length === 1 && dh.primary.sources.slice().sort().join() === 'other,rank_math' && dh.primary.values.address?.streetAddress === ADDRESS.streetAddress, JSON.stringify({ n: dh.organizations.length, p: dh.primary }));
  const auditG = python(await html(`${SITE}/`), 'audit', `${SITE}/`);
  check('the audit no longer reports a missing address on the home page', !auditG.messages.some((m) => /address/.test(m)), JSON.stringify(auditG.messages));
  await svc.undo({ projectId, changeId: change3._id, userId: user });
}

main()
  .catch((e) => { results.fail += 1; console.error('E2E error:', e?.stack || e); })
  .finally(async () => {
    for (const fn of cleanup.reverse()) { try { await fn(); } catch { /* best effort */ } }
    console.log(`\n${results.pass} passed, ${results.fail} failed`);
    process.exit(results.fail ? 1 : 0);
  });
