import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  siteStateOf, siteBlock, schemaTypePage, issueVerdict, pageVerdict, builderOf, getAuthorFixEligibility, clearEligibilityCache, AUTHOR_FIX_MIN_BRIDGE,
} from './eligibility.js';

const ready = (provider = 'rank_math', version = AUTHOR_FIX_MIN_BRIDGE) => siteStateOf({ connected: true, bridge: { installed: true, bridgeVersion: version, provider } });

describe('site state', () => {
  test('needs the Bridge version that has the author profile and the Rank Math page-schema lookup', () => {
    assert.equal(AUTHOR_FIX_MIN_BRIDGE, '1.10.1');
  });
  test('not connected / missing / old / unreachable / out of scope / ready', () => {
    assert.equal(siteStateOf({ connected: false }).state, 'not_connected');
    assert.equal(siteStateOf({ connected: true, bridge: { installed: false } }).state, 'bridge_missing');
    const old = siteStateOf({ connected: true, bridge: { installed: true, bridgeVersion: '1.7.0', provider: 'rank_math' } });
    assert.equal(old.state, 'bridge_update');
    assert.match(old.message, /^Update the Odito plugin on your site/);
    assert.equal(siteStateOf({ connected: true, bridge: { installed: true, bridgeVersion: '1.10.0', provider: 'yoast' } }).state, 'bridge_update');
    assert.equal(siteStateOf({ connected: true, error: new Error('timeout') }).state, 'unreachable');
    assert.equal(ready('aioseo').state, 'out_of_scope');
    assert.equal(ready('multiple').state, 'out_of_scope');
    for (const p of ['rank_math', 'yoast', 'none']) assert.equal(ready(p).state, 'ready');
  });
});

describe('each reason Odito cannot apply is its own state', () => {
  const plugin = (over) => ({ connected: true, pluginVersion: '2.1.0', fixes: { available: true, allowed: false, needsUpdate: false }, ...over });
  const who = (site) => issueVerdict('invalid_schema_type', site, [{ url: 'https://x.test/a', supported: true }]).who;
  test('connect / update / allow / not answering, each with its own message; never plain "You"', () => {
    const states = {
      connect: siteStateOf({ connected: false }),
      update: siteStateOf({ connected: false, plugin: plugin({ pluginVersion: '1.3.0', fixes: { available: true, needsUpdate: true } }) }),
      allow: siteStateOf({ connected: false, plugin: plugin() }),
      offline: siteStateOf({ connected: true, error: new Error('timeout') }),
    };
    for (const [expected, site] of Object.entries(states)) {
      assert.equal(who(site), expected);
      assert.ok(siteBlock(site).message && siteBlock(site).code);
    }
    assert.equal(new Set(Object.values(states).map((x) => x.message)).size, 4);
    assert.match(states.update.message, /1\.3\.0.*version 2\.0\.0 or newer/);
    assert.match(states.allow.message, /Allow Odito to apply fixes/);
    assert.doesNotMatch(Object.values(states).map((x) => x.message).join(' '), /Application Password/i);
    assert.equal(siteBlock(ready()), null);
  });
  test('schema type list: service, blog list and shop pages say why they are not automatic yet', () => {
    const p = { url: 'https://x.test/a', supported: true, reason: null };
    assert.equal(schemaTypePage(p, { pageType: 'legal' }).supported, true);
    for (const v of ['1.13.0', undefined]) assert.deepEqual([schemaTypePage(p, { pageType: 'service' }, { bridgeVersion: v }).update, /2\.2\.0/.test(schemaTypePage(p, { pageType: 'service' }, { bridgeVersion: v }).reason)], [true, true]);
    assert.equal(schemaTypePage(p, { pageType: 'service' }, { bridgeVersion: '1.14.0' }).supported, true);
    const old = schemaTypePage({ ...p }, { pageType: 'service' }, { bridgeVersion: '1.13.0' });
    assert.equal(issueVerdict('invalid_schema_type', { state: 'ready', seoPlugin: 'yoast' }, [old]).who, 'update');
    assert.equal(issueVerdict('invalid_schema_type', { state: 'ready', seoPlugin: 'yoast' }, [old, p]).who, 'auto', 'the other pages can still be fixed');
    for (const [manualReason, says] of [['blog_index', /blog posts/], ['shop_page', /shop page/]]) {
      const page = schemaTypePage(p, { manualReason });
      assert.deepEqual([page.supported, page.paste, says.test(page.reason)], [true, true, true]);
      const v = issueVerdict('invalid_schema_type', { state: 'ready', seoPlugin: 'yoast' }, [page]);
      assert.deepEqual([v.who, v.paste, v.autoPages], ['auto', true, 0], 'the chat gives ready schema instead');
    }
    const both = issueVerdict('invalid_schema_type', { state: 'ready', seoPlugin: 'yoast' }, [p, schemaTypePage(p, { manualReason: 'blog_index' })]);
    assert.deepEqual([both.who, both.paste, both.autoPages], ['auto', undefined, 1]);
  });
});

describe('pages and issues', () => {
  test('builder markers: unsupported builders first, then Divi, the block editor, else Classic', () => {
    assert.equal(builderOf(null), 'unknown');
    assert.equal(builderOf({ elementor: true, gutenberg: true }), 'elementor');
    assert.equal(builderOf({ divi: true, gutenberg: true }), 'divi');
    assert.equal(builderOf({ gutenberg: true }), 'gutenberg');
    assert.equal(builderOf({}), 'classic');
    assert.equal(pageVerdict('https://x.test/a', 'elementor').supported, false);
    assert.equal(pageVerdict('https://x.test/a', 'unknown').supported, true);
  });

  const pages = [pageVerdict('https://x.test/a', 'gutenberg'), pageVerdict('https://x.test/b', 'elementor'), pageVerdict('https://x.test/c', 'divi')];
  test('mixed pages: auto on 2 of 3', () => {
    const v = issueVerdict('author_photo', ready(), pages);
    assert.deepEqual([v.who, v.autoPages, v.totalPages], ['auto', 2, 3]);
    assert.match(v.reason, /1 of 3 pages/);
  });
  test('every page on an unsupported builder: you', () => {
    assert.equal(issueVerdict('author_photo', ready(), [pages[1]]).who, 'you');
  });
  test('old or missing Bridge: update, whatever the pages', () => {
    const v = issueVerdict('author_photo', siteStateOf({ connected: true, bridge: { installed: true, bridgeVersion: '1.7.0', provider: 'rank_math' } }), pages);
    assert.deepEqual([v.who, v.autoPages], ['update', 0]);
  });
  test('no SEO plugin: schema type gives ready schema to paste, the Person graph stays manual, headings and the author box are auto', () => {
    for (const site of [ready('none'), ready('aioseo')]) { const v = issueVerdict('invalid_schema_type', site, pages); assert.deepEqual([v.who, v.paste, v.autoPages], ['auto', true, 0]); }
    assert.equal(issueVerdict('person_schema_linked', ready('none'), pages).who, 'you');
    assert.equal(issueVerdict('heading_hierarchy_skipped', ready('none'), pages).who, 'auto');
  });
});

describe('getAuthorFixEligibility on a throwaway database', () => {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017/odito_test_author_fix_eligibility';
  const pid = new mongoose.Types.ObjectId();
  before(async () => {
    await mongoose.connect(uri);
    const db = mongoose.connection.db;
    await db.collection('seo_page_issues').insertMany([
      { projectId: pid, issue_code: 'author_photo', page_url: 'https://x.test/post-a', status: 'open', category: 'EEAT' },
      { projectId: pid, issue_code: 'author_photo', page_url: 'https://x.test/post-b', status: 'open', category: 'EEAT' },
      { projectId: pid, issue_code: 'author_photo', page_url: 'https://x.test/post-b', status: 'open', category: 'EEAT' },
      { projectId: pid, issue_code: 'author_photo', page_url: 'https://x.test/old', status: 'resolved', category: 'EEAT' },
      { projectId: pid, issue_code: 'meta_description', page_url: 'https://x.test/post-a', status: 'open', category: 'Content' },
    ]);
    await db.collection('seo_page_data').insertMany([
      { projectId: pid, url: 'https://x.test/post-a', raw_html: '<body class="single single-post"><div class="wp-block-group">x</div>' },
      { projectId: pid, url: 'https://x.test/post-b', raw_html: '<body class="single elementor-default elementor-page elementor-page-42"><div data-elementor-type="wp-post">' },
    ]);
  });
  after(async () => {
    if (mongoose.connection.db) await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  const deps = (bridge, calls) => ({
    wordPressService: { getConnectionStatus: async () => ({ connected: true }), getHydratedConnectionOrThrow: async () => ({ _id: 'c1' }) },
    bridgeService: { getBridgeStatus: async () => { calls.n += 1; return bridge; } },
  });

  test('open issues only, deduplicated; builder read from the stored HTML; the Bridge read is cached', async () => {
    clearEligibilityCache();
    const calls = { n: 0 };
    const d = deps({ installed: true, bridgeVersion: '1.10.1', provider: 'rank_math' }, calls);
    const out = await getAuthorFixEligibility(String(pid), d);
    assert.equal(out.site.state, 'ready');
    assert.deepEqual(Object.keys(out.issues), ['author_photo']);
    const v = out.issues.author_photo;
    assert.deepEqual([v.who, v.autoPages, v.totalPages], ['auto', 1, 2]);
    assert.deepEqual(Object.fromEntries(v.pages.map((p) => [p.url, p.builder])), { 'https://x.test/post-a': 'gutenberg', 'https://x.test/post-b': 'elementor' });
    await getAuthorFixEligibility(String(pid), d);
    assert.equal(calls.n, 1);
  });

  test('an old Bridge: update, no page reads needed', async () => {
    clearEligibilityCache();
    const out = await getAuthorFixEligibility(String(pid), deps({ installed: true, bridgeVersion: '1.7.0', provider: 'rank_math' }, { n: 0 }));
    assert.equal(out.issues.author_photo.who, 'update');
  });
});
