import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectBreadcrumbHtml, planBreadcrumbOutput, verifyBreadcrumbOutput, verifyBreadcrumbOutputOff, trailText } from './breadcrumbOutput.js';

const SITE = 'https://infiniteglobal.com';
const page = (path) => `${SITE}${path}`;
const list = (items, id = null) => ({
  '@type': 'BreadcrumbList', ...(id ? { '@id': id } : {}),
  itemListElement: items.map(([name, url], i) => ({ '@type': 'ListItem', position: i + 1, name, item: url })),
});
const script = (value, cls = '') => `<script type="application/ld+json"${cls ? ` class="${cls}"` : ''}>${JSON.stringify(value)}</script>`;
const html = (...scripts) => `<html><head>${scripts.join('')}</head><body><h1>x</h1></body></html>`;
const BRIDGE = { installed: true, version: '1.11.0' };
const TRAIL = (path, name) => [{ name: 'Home', url: `${SITE}/` }, { name, url: page(path) }];
const webPage = { '@type': 'WebPage', '@id': `${SITE}/blog/#webpage` };

describe('duplicate detection on the live page', () => {
  test('Yoast graph with a BreadcrumbList -> already present (Yoast), never a conflict', () => {
    const h = html(script({ '@context': 'https://schema.org', '@graph': [webPage, list([['Home', `${SITE}/`], ['Blog', page('/blog/')]], `${SITE}/blog/#breadcrumb`)] }, 'yoast-schema-graph'));
    const found = inspectBreadcrumbHtml(h, page('/blog/'));
    assert.deepEqual(found.lists.map((l) => [l.source, l.valid]), [['yoast', true]]);
    const plan = planBreadcrumbOutput({ bridge: BRIDGE, state: { enabled: false, provider: 'yoast' }, preview: [{ url: page('/blog/'), kind: 'posts_page', trail: TRAIL('/blog/', 'Blog') }], live: [{ url: page('/blog/'), html: h }] });
    assert.equal(plan.status, 'already_present');
    assert.match(plan.pages[0].reason, /Yoast SEO already outputs a valid BreadcrumbList here: Home › Blog/);
  });

  test('Rank Math breadcrumbs on (BreadcrumbList in rank-math-schema) -> already present', () => {
    const h = html(script({ '@context': 'https://schema.org', '@graph': [list([['Home', SITE], ['SEO Services', page('/seo-services/')]], `${page('/seo-services/')}#breadcrumb`)] }, 'rank-math-schema'));
    const plan = planBreadcrumbOutput({ bridge: BRIDGE, state: { enabled: false, provider: 'rank_math', seo_plugin_breadcrumbs: { rank_math: true } }, preview: [], live: [{ url: page('/seo-services/'), html: h }] });
    assert.equal(plan.status, 'already_present');
    assert.equal(plan.pages[0].status, 'already_present');
  });

  test('a BROKEN BreadcrumbList in the SEO plugin graph (Rank Math on the posts page: Home only) -> plugin_invalid, never will_add', () => {
    // Found on the local WordPress: Odito steps aside wherever the plugin graph has a list, so "will_add" here could only fail verification.
    const broken = html(script({ '@context': 'https://schema.org', '@graph': [webPage, list([['Home', `${SITE}/`]], `${SITE}/blog/#breadcrumb`)] }, 'rank-math-schema'));
    const ok = html(script({ '@context': 'https://schema.org', '@graph': [list([['Home', `${SITE}/`], ['AI', page('/ai/')]])] }, 'rank-math-schema'));
    const plan = planBreadcrumbOutput({ bridge: BRIDGE, state: { enabled: false, provider: 'rank_math', seo_plugin_breadcrumbs: { rank_math: true } },
      preview: [{ url: page('/blog/'), kind: 'posts_page', trail: TRAIL('/blog/', 'Blog') }], live: [{ url: page('/blog/'), html: broken }, { url: page('/ai/'), html: ok }] });
    assert.deepEqual(plan.pages.map((p) => p.status), ['plugin_invalid', 'already_present']);
    assert.match(plan.pages[0].reason, /Rank Math outputs a BreadcrumbList here, but it has only 1 item\(s\)\. .*fix it in Rank Math/);
    assert.equal(plan.status, 'nothing_to_do');
    assert.match(plan.message, /1 page\(s\) get a broken BreadcrumbList from the SEO plugin/);
  });

  test('no BreadcrumbList anywhere -> ready, one site-wide proposal with the exact trail per page', () => {
    const h = html(script({ '@context': 'https://schema.org', '@graph': [webPage] }, 'rank-math-schema'));
    const urls = ['/blockchain/', '/blog/', '/ai-automation/', '/it-consulting/', '/seo-services/'].map(page);
    const plan = planBreadcrumbOutput({
      bridge: BRIDGE,
      state: { enabled: false, provider: 'rank_math', seo_plugin_breadcrumbs: { rank_math: false } },
      preview: urls.map((u) => ({ url: u, kind: 'post', post_id: 7, trail: TRAIL(new URL(u).pathname, 'Page') })),
      live: urls.map((u) => ({ url: u, html: h })),
    });
    assert.equal(plan.status, 'ready');
    assert.equal(plan.counts.will_add, 5);
    assert.deepEqual(plan.pages.map((p) => p.status), Array(5).fill('will_add'));
    assert.equal(trailText(plan.pages[0].trail), 'Home › Page');
    assert.equal(plan.pages[0].postId, 7);
    assert.match(plan.choice, /Rank Math is installed with its breadcrumbs off\. Odito adds its own BreadcrumbList to Rank Math's schema instead of changing your Rank Math settings/);
    assert.match(plan.message, /One approval/);
  });

  test('a BreadcrumbList printed by the theme (outside any SEO plugin graph) -> conflict for the whole site', () => {
    const theme = html(script({ '@context': 'https://schema.org', ...list([['Home', `${SITE}/`], ['Blog', page('/blog/')]]) }));
    const none = html();
    const plan = planBreadcrumbOutput({
      bridge: BRIDGE, state: { enabled: false, provider: 'none' },
      preview: [{ url: page('/blog/'), trail: TRAIL('/blog/', 'Blog') }, { url: page('/x/'), trail: TRAIL('/x/', 'X') }],
      live: [{ url: page('/blog/'), html: theme }, { url: page('/x/'), html: none }],
    });
    assert.equal(plan.status, 'conflict');
    assert.equal(plan.pages[0].status, 'theme_conflict');
  });

  test('Odito\'s own output (its @id) is recognised, not mistaken for a theme', () => {
    const h = html(script({ '@context': 'https://schema.org', ...list([['Home', `${SITE}/`], ['Blog', page('/blog/')]], `${page('/blog')}/#odito-breadcrumb`) }, 'odito-breadcrumb-schema'));
    assert.equal(inspectBreadcrumbHtml(h, page('/blog/')).lists[0].source, 'odito');
  });

  test('home page and unknown URLs get no trail; the front page alone is nothing to do', () => {
    const plan = planBreadcrumbOutput({ bridge: BRIDGE, state: { enabled: false }, preview: [{ url: `${SITE}/`, kind: 'front_page', trail: [] }], live: [{ url: `${SITE}/`, html: html() }] });
    assert.equal(plan.status, 'nothing_to_do');
    assert.match(plan.pages[0].reason, /home page/);
  });
});

describe('plugin version and state', () => {
  test('Bridge older than 1.11.0 -> "Update the Odito SEO Bridge plugin to 1.11.0"', () => {
    const plan = planBreadcrumbOutput({ bridge: { installed: true, version: '1.10.1' }, state: null });
    assert.equal(plan.status, 'update_plugin');
    assert.match(plan.message, /Update the Odito SEO Bridge plugin to 1\.11\.0 or newer to use this fix \(this site has 1\.10\.1\)/);
  });
  test('no Bridge -> install message', () => {
    assert.match(planBreadcrumbOutput({ bridge: { installed: false }, state: null }).message, /Install the Odito SEO Bridge plugin 1\.11\.0/);
  });
  test('switch already on -> already_on, nothing to approve', () => {
    const plan = planBreadcrumbOutput({ bridge: BRIDGE, state: { enabled: true }, preview: [{ url: page('/a/'), trail: TRAIL('/a/', 'A') }], live: [{ url: page('/a/'), html: html() }] });
    assert.equal(plan.status, 'already_on');
  });
});

describe('verification after the switch', () => {
  const pages = [{ url: page('/a/'), trail: TRAIL('/a/', 'A') }, { url: page('/b/'), trail: TRAIL('/b/', 'B') }];
  const good = (u, name) => html(script({ '@context': 'https://schema.org', '@graph': [list([['Home', `${SITE}/`], [name, u]], `${u}#odito-breadcrumb`)] }, 'rank-math-schema'));

  test('every page shows exactly one matching BreadcrumbList -> verified', async () => {
    const fetchHtml = async (u) => ({ html: good(u, u.endsWith('/a/') ? 'A' : 'B') });
    const v = await verifyBreadcrumbOutput({ pages, siteUrl: SITE }, { fetchHtml });
    assert.equal(v.ok, true);
    assert.deepEqual(v.failed, []);
  });

  test('one page shows two BreadcrumbLists -> failed, with that page and why', async () => {
    const fetchHtml = async (u) => ({ html: u.endsWith('/b/') ? good(u, 'B') + script({ '@context': 'https://schema.org', ...list([['Home', `${SITE}/`], ['B', u]]) }) : good(u, 'A') });
    const v = await verifyBreadcrumbOutput({ pages, siteUrl: SITE }, { fetchHtml });
    assert.equal(v.ok, false);
    assert.deepEqual(v.failed.map((f) => f.url), [page('/b/')]);
    assert.match(v.failed[0].reasons.join(' '), /2 BreadcrumbList entities/);
  });

  test('a page that cannot be fetched does not prove the change -> not verified', async () => {
    const fetchHtml = async (u) => { if (u.endsWith('/b/')) throw Object.assign(new Error('timeout'), { code: 'FETCH_FAILED' }); return { html: good(u, 'A') }; };
    const v = await verifyBreadcrumbOutput({ pages, siteUrl: SITE }, { fetchHtml });
    assert.equal(v.ok, false);
    assert.equal(v.failed[0].url, page('/b/'));
  });

  test('a different trail than the preview -> failed', async () => {
    const fetchHtml = async (u) => ({ html: html(script({ '@context': 'https://schema.org', ...list([['Home', `${SITE}/`], ['Services', `${SITE}/services/`], ['A', u]]) }, 'rank-math-schema')) });
    const v = await verifyBreadcrumbOutput({ pages: [pages[0]], siteUrl: SITE }, { fetchHtml });
    assert.equal(v.ok, false);
  });

  test('after the undo, no page may still show Odito\'s list', async () => {
    const off = await verifyBreadcrumbOutputOff({ pages, siteUrl: SITE }, { fetchHtml: async () => ({ html: html() }) });
    assert.equal(off.ok, true);
    const still = await verifyBreadcrumbOutputOff({ pages, siteUrl: SITE }, { fetchHtml: async (u) => ({ html: good(u, 'A') }) });
    assert.equal(still.ok, false);
  });
});
