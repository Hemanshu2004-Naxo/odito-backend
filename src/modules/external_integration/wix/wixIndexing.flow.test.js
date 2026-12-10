import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/**
 * Canonical URL, noindex and nofollow on the Wix homepage: the pure tag helpers, then the whole change flow
 * (propose -> approve -> execute -> verify -> undo) against an in-memory Wix and public page. No network.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../../agent/model/AgentChange.js';
import { createChangeService, ChangeError } from '../../agent/service/changeService.js';
import { createWixHomepageSeoWriter, createWixPageSeoWriter } from '../../agent/tools/writers/wixHomepageSeoWriter.js';
import {
  tagKey, tagValue, unwrapResolved, mergeRobotsContent, headerRobotsTokens, robotsFlags, effectiveRobots, parseHead,
  mergeCanonicalRobots, canonicalAndRobots, indexingNotes, WixTagError,
} from './wixSeoTags.js';
import WixConnection from '../model/WixConnection.js';
import { createWixService } from './wixService.js';

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('robots helpers', () => {
  test('mergeRobotsContent changes only the index/follow directive and keeps the others in place', () => {
    assert.equal(mergeRobotsContent('index, follow', { noindex: true }), 'noindex, follow');
    assert.equal(mergeRobotsContent('index, follow, max-image-preview:large', { nofollow: true }), 'index, nofollow, max-image-preview:large');
    assert.equal(mergeRobotsContent('noindex, max-image-preview:large', { noindex: false }), 'index, max-image-preview:large');
    assert.equal(mergeRobotsContent('max-snippet:-1, noarchive', { noindex: true }), 'noindex, max-snippet:-1, noarchive');
    assert.equal(mergeRobotsContent('', { nofollow: true }), 'nofollow');
    assert.equal(mergeRobotsContent(null, { noindex: true, nofollow: true }), 'noindex, nofollow');
    assert.equal(mergeRobotsContent('noindex', { nofollow: true }), 'noindex, nofollow');
  });

  test("'none' and 'all' are expanded so the untouched half survives", () => {
    assert.equal(mergeRobotsContent('none', { noindex: false }), 'index, nofollow');
    assert.equal(mergeRobotsContent('all', { nofollow: true }), 'index, nofollow');
  });

  test('a flag left undefined is untouched; case and spacing are normalised', () => {
    assert.equal(mergeRobotsContent('NoIndex ,  Follow', {}), 'noindex, follow');
    assert.deepEqual(robotsFlags('none'), { noindex: true, nofollow: true });
    assert.deepEqual(robotsFlags('index, follow'), { noindex: false, nofollow: false });
  });

  test('X-Robots-Tag: unprefixed and googlebot parts apply, other crawlers do not; valued directives are not agents', () => {
    assert.deepEqual(headerRobotsTokens('noindex, nofollow'), ['noindex', 'nofollow']);
    assert.deepEqual(headerRobotsTokens('max-image-preview:large, noarchive'), ['max-image-preview:large', 'noarchive']);
    assert.deepEqual(headerRobotsTokens('otherbot: noindex, nofollow'), []);
    assert.deepEqual(headerRobotsTokens('googlebot: noindex'), ['noindex']);
  });

  test('effectiveRobots: any robots meta tag or the header saying "no" wins', () => {
    const head = parseHead('<head><meta name="robots" content="index, follow"><meta name="robots" content="nofollow"></head>');
    const r = effectiveRobots(head, { 'x-robots-tag': 'noindex' });
    assert.deepEqual([r.noindex, r.nofollow, r.metaNoindex, r.headerNoindex], [true, true, false, true]);
    assert.deepEqual(r.meta, ['index, follow', 'nofollow']);
  });
});

describe('mergeCanonicalRobots + canonicalAndRobots', () => {
  const OWN = [{ type: 'meta', props: { property: 'og:image', content: 'x.jpg' } }];
  test('adds a canonical / robots override when the page has none, keeping every other tag', () => {
    const out = mergeCanonicalRobots(OWN, { canonical: { mode: 'custom', url: 'https://a.example/' }, robots: 'noindex' });
    assert.deepEqual(out.map(tagKey), ['meta:property:og:image', 'link:canonical', 'meta:name:robots']);
    assert.deepEqual(out[0], OWN[0]);
  });
  test('restoring the default removes only the page\'s own canonical', () => {
    const out = mergeCanonicalRobots([...OWN, { type: 'link', props: { rel: 'canonical', href: 'https://b.example/' } }], { canonical: { mode: 'default' } });
    assert.deepEqual(out, OWN);
  });
  test('duplicate or disabled overrides of the tag being changed are refused', () => {
    const dup = [{ type: 'meta', props: { name: 'robots', content: 'index' } }, { type: 'meta', props: { name: 'robots', content: 'noindex' } }];
    assert.throws(() => mergeCanonicalRobots(dup, { robots: 'noindex' }), (e) => e instanceof WixTagError && e.code === 'DUPLICATE_ROBOTS_TAG');
    assert.throws(() => mergeCanonicalRobots([{ type: 'link', props: { rel: 'canonical', href: 'https://b.example/' }, disabled: true }], { canonical: { mode: 'default' } }), (e) => e.code === 'CANONICAL_TAG_DISABLED');
    // untouched duplicates are not this change's business
    assert.equal(mergeCanonicalRobots(dup, { canonical: { mode: 'custom', url: 'https://a.example/' } }).length, 3);
  });
  test('canonicalAndRobots reports the page\'s own value, else the inherited one, with its source', () => {
    const resolved = [{ tag: { type: 'link', props: { rel: 'canonical', href: 'https://home.example' } } }, { tag: { type: 'meta', props: { name: 'robots', content: 'index, follow' } } }];
    assert.deepEqual(canonicalAndRobots([], resolved), { canonical: 'https://home.example', canonicalSource: 'inherited', robots: 'index, follow', robotsSource: 'inherited' });
    assert.deepEqual(canonicalAndRobots([{ type: 'meta', props: { name: 'robots', content: 'noindex' } }], resolved).robotsSource, 'page');
    assert.deepEqual(canonicalAndRobots([], []), { canonical: null, canonicalSource: null, robots: null, robotsSource: null });
  });
  test('indexingNotes explains inherited values, a canonical that points elsewhere, and an X-Robots-Tag header', () => {
    const notes = indexingNotes({
      homeUrl: 'https://home.example',
      draft: { canonicalSource: 'page', robotsSource: 'inherited' },
      live: { canonical: 'https://other.example/', canonicalCount: 1, robots: { meta: ['index'], headerNoindex: true, headerNofollow: false } },
    }).map((n) => n.code);
    assert.deepEqual(notes, ['CANONICAL_ELSEWHERE', 'ROBOTS_INHERITED', 'ROBOTS_HEADER']);
  });
});

// ── flow ─────────────────────────────────────────────────────────────────────────────────────────────────────────

dotenv.config();
process.env.WIX_CREDENTIAL_ENCRYPTION_KEY = process.env.WIX_CREDENTIAL_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const DB_NAME = `odito_wix_idx_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    await WixConnection.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
const skip = () => !mongoAvailable;

const PROJECT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const HOME = 'https://www.vibrant.example';
const ITEM = 'c1dmp';
const KEY = 'IST.test-wix-api-key-ABCDEFGHIJ0123456789';
const SITE_ID = '1a2b3c4d-1234-5678-9abc-1234567890ab';

const OG = { type: 'meta', props: { property: 'og:image', content: 'https://static.wixstatic.com/hero.jpg' }, custom: false, disabled: false };
const CUSTOM = { type: 'meta', props: { name: 'theme-color', content: '#ff3366' }, custom: true };
const ROBOTS_OWN = (content) => ({ type: 'meta', props: { name: 'robots', content } });
const CANONICAL_OWN = (href) => ({ type: 'link', props: { rel: 'canonical', href } });
const PATTERN = [
  { type: 'title', children: 'Home | Vibrant Online Store' },
  { type: 'meta', props: { name: 'description', content: 'Shop bright, sustainable homeware.' } },
  { type: 'meta', props: { name: 'robots', content: 'index, follow, max-image-preview:large' } },
  { type: 'link', props: { rel: 'canonical', href: HOME } },
];
const clone = (v) => JSON.parse(JSON.stringify(v));

/** A Wix page with a draft and a published revision; the public page renders the published one (plus any header). */
function makeWix({ draft = [OG, CUSTOM], published = null } = {}) {
  const s = { draft: clone(draft), published: clone(published ?? draft), staleFetches: 0, lastPage: null, setCalls: [], resetCalls: 0, responseHeaders: {} };
  const resolve = (own) => {
    const map = new Map(PATTERN.map((t) => [tagKey(t), t]));
    for (const t of own) map.set(tagKey(t), t);
    return [...map.values()].map((tag) => ({ tag, source: own.includes(tag) ? 'ITEM' : 'TAG_SOURCE_DEFAULT_PATTERN' }));
  };
  const render = () => {
    const tags = resolve(s.published).map(unwrapResolved).filter((t) => t.disabled !== true);
    const parts = tags.map((t) => {
      if (t.type === 'title') return `<title>${t.children}</title>`;
      if (t.type === 'link') return `<link rel="${t.props.rel}" href="${t.props.href}">`;
      const attr = t.props.name ? `name="${t.props.name}"` : `property="${t.props.property}"`;
      return `<meta ${attr} content="${tagValue(t)}">`;
    });
    return `<html><head>${parts.join('')}<meta name="generator" content="Wix.com Website Builder"></head><body>"routes":{"./":{"type":"Static","pageId":"${ITEM}"}}</body></html>`;
  };
  const api = {
    async getItemSeoTags(_creds, itemId) {
      assert.equal(itemId, ITEM);
      return { itemId, tags: clone(s.draft), hasOverride: s.draft.length > 0, resolvedTags: resolve(clone(s.draft)) };
    },
    async listStaticPageSeoTags() {
      return [{ itemId: 'about1', tags: [], resolvedTags: [{ tag: CANONICAL_OWN(`${HOME}/about`) }] }, { itemId: ITEM, tags: clone(s.draft), resolvedTags: resolve(clone(s.draft)) }];
    },
    async listPublishedSiteUrls() { return [{ url: HOME, primary: true, urlType: 'PREMIUM' }]; },
    async setItemSeoTags(_creds, itemId, tags, { publish }) {
      s.setCalls.push({ itemId, tags: clone(tags), publish });
      s.draft = clone(tags);
      if (publish) s.published = clone(tags);
      return { itemSeoTags: { itemId, tags } };
    },
    async resetItemSeoTagsToDefault() { s.resetCalls += 1; s.draft = []; s.published = []; return {}; },
  };
  const fetchHtml = async () => {
    if (s.staleFetches > 0 && s.lastPage) { s.staleFetches -= 1; return s.lastPage; }
    s.lastPage = { html: render(), headers: { ...s.responseHeaders } };
    return s.lastPage;
  };
  return { s, api, fetchHtml };
}

let wix; let svc;
function setup(options) {
  wix = makeWix(options);
  const writer = createWixHomepageSeoWriter({ api: wix.api, fetchHtml: wix.fetchHtml, verifyAttempts: 2, verifyDelayMs: 0, sleepFn: async () => {} });
  svc = createChangeService({
    writers: { wix_homepage_seo: writer },
    siteContext: async () => ({ platform: 'wix', connection: { status: 'connected', homepage: { item_id: ITEM, url: HOME } }, credentials: { apiKey: KEY, siteId: SITE_ID }, bridge: null }),
    holder: 'test',
    log: { info() {} },
  });
}
const propose = (value) => svc.propose({ projectId: PROJECT, tool: 'wix_homepage_seo', target: { url: HOME }, after: value, proposedBy: { kind: 'user' } });
const approveAndRun = async (change) => {
  await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
  return svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
};
const keysOf = (tags) => tags.map(tagKey);

beforeEach(async () => { if (mongoAvailable) { await AgentChange.deleteMany({}); await WixConnection.deleteMany({}); } });

describe('Wix homepage canonical / noindex / nofollow through the change service', () => {
  test('canonical only: one Set call adds the page\'s own canonical; title, description and unrelated tags untouched; verified', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const url = 'https://www.vibrant.example/shop';
    const { change } = await propose({ canonical: { mode: 'custom', url } });
    assert.deepEqual(change.after.changed, ['canonical']);
    assert.equal(change.before.canonical, HOME);
    assert.equal(change.before.canonicalSource, 'inherited');
    assert.equal(change.after.canonical, url);
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.deepEqual(done.verification.live.fields.map((f) => [f.field, f.state]), [['canonical', 'live']]);
    const sent = wix.s.setCalls[0];
    assert.equal(sent.publish, true);
    assert.deepEqual(keysOf(sent.tags), ['meta:property:og:image', 'meta:name:theme-color', 'link:canonical']);
    assert.deepEqual(sent.tags[0], OG);
    assert.deepEqual(sent.tags[1], CUSTOM);
    assert.ok(!keysOf(sent.tags).includes('title'), 'the inherited title stays inherited');
  });

  test('noindex only: inherited robots become the page\'s own tag with only index changed (max-image-preview kept); verified', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose({ noindex: true });
    assert.deepEqual(change.after.changed, ['noindex']);
    assert.equal(change.before.noindex, false);
    assert.equal(change.after.robots, 'noindex, follow, max-image-preview:large');
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.equal(done.verification.live.observed.noindex, true);
    assert.equal(done.verification.live.observed.nofollow, false);
    const robots = wix.s.setCalls[0].tags.filter((t) => tagKey(t) === 'meta:name:robots');
    assert.equal(robots.length, 1, 'no duplicate robots tag');
    assert.equal(robots[0].props.content, 'noindex, follow, max-image-preview:large');
  });

  test('nofollow only on a page with its own robots tag: that tag is edited in place, nothing else changes', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG, ROBOTS_OWN('index, follow, noarchive'), CUSTOM] });
    const { change } = await propose({ nofollow: true });
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    const sent = wix.s.setCalls[0].tags;
    assert.deepEqual(keysOf(sent), ['meta:property:og:image', 'meta:name:robots', 'meta:name:theme-color']);
    assert.equal(sent[1].props.content, 'index, nofollow, noarchive');
  });

  test('turning noindex off writes an explicit "index" and keeps nofollow', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG, ROBOTS_OWN('noindex, nofollow')] });
    const { change } = await propose({ noindex: false });
    assert.equal(change.after.robots, 'index, nofollow');
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.equal(done.verification.live.observed.noindex, false);
    assert.equal(done.verification.live.observed.nofollow, true);
  });

  test('restoring the default canonical removes only the page\'s own canonical; verified against what Wix now resolves', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG, CANONICAL_OWN('https://www.vibrant.example/old'), CUSTOM] });
    const { change } = await propose({ canonical: { mode: 'default' } });
    assert.equal(change.before.canonicalSource, 'page');
    assert.equal(change.after.canonical, null);
    assert.equal(change.after.canonicalMode, 'default');
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.deepEqual(wix.s.setCalls[0].tags, [OG, CUSTOM]);
    assert.equal(done.verification.live.observed.canonical, HOME);
  });

  test('restoring the default when the canonical was the page\'s only own tag resets to default (no empty list sent)', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [CANONICAL_OWN('https://www.vibrant.example/old')] });
    const { change } = await propose({ canonical: { mode: 'default' } });
    const done = await approveAndRun(change);
    assert.equal(wix.s.resetCalls, 1);
    assert.equal(wix.s.setCalls.length, 0);
    assert.equal(done.status, 'verified');
  });

  test('restoring the default when there is no own canonical is NO_CHANGE; so is a flag that is already set', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    await assert.rejects(propose({ canonical: { mode: 'default' } }), (e) => e instanceof ChangeError && e.code === 'NO_CHANGE' && /canonical/.test(e.message));
    await assert.rejects(propose({ noindex: false, nofollow: false }), (e) => e.code === 'NO_CHANGE');
  });

  test('title + noindex together: both written in one call, an untouched description stays inherited', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose({ title: 'Vibrant | Bright Homeware', description: 'Shop bright, sustainable homeware.', noindex: true });
    assert.deepEqual(change.after.changed, ['title', 'noindex'], 'the unchanged description is dropped');
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.deepEqual(keysOf(wix.s.setCalls[0].tags), ['meta:property:og:image', 'meta:name:theme-color', 'title', 'meta:name:robots']);
  });

  test('undo of a noindex change puts the previous tags back and verifies the page is indexable again', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose({ noindex: true });
    await approveAndRun(change);
    const undone = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(undone.status, 'rolled_back');
    assert.equal(undone.rollback.live.state, 'live');
    assert.deepEqual(wix.s.draft, [OG, CUSTOM]);
    assert.equal(undone.rollback.live.observed.noindex, false);
  });

  test('still the old value on the public page -> executed + pending (field by field); a later re-check verifies', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose({ canonical: { mode: 'custom', url: 'https://www.vibrant.example/shop' }, nofollow: true });
    await wix.fetchHtml();
    wix.s.staleFetches = 99;
    const done = await approveAndRun(change);
    assert.equal(done.status, 'executed');
    assert.equal(done.verification.live.state, 'pending');
    assert.deepEqual(done.verification.live.fields.map((f) => [f.field, f.state]), [['canonical', 'pending'], ['nofollow', 'pending']]);
    wix.s.staleFetches = 0;
    const rechecked = await svc.recheckLive({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(rechecked.status, 'verified');
  });

  test('an X-Robots-Tag: noindex header keeps the page out of search: turning noindex off is never "live and verified"', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG, ROBOTS_OWN('noindex')] });
    wix.s.responseHeaders = { 'x-robots-tag': 'noindex' };
    const { change } = await propose({ noindex: false });
    const done = await approveAndRun(change);
    assert.equal(done.status, 'executed');
    assert.equal(done.verification.live.state, 'mismatch');
    assert.equal(done.verification.live.fields[0].state, 'header');
    assert.equal(done.verification.live.observed.xRobotsTag, 'noindex');
  });

  test('a noindex added on the live page only (not in the Wix draft) stops the proposal', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG], published: [OG, ROBOTS_OWN('noindex')] });
    await assert.rejects(propose({ canonical: { mode: 'custom', url: 'https://www.vibrant.example/shop' } }), (e) => e.code === 'DRAFT_LIVE_CONFLICT' && /robots/.test(e.message));
    assert.equal(wix.s.setCalls.length, 0);
  });

  test('tags edited in Wix after the preview: nothing written (LIVE_VALUE_CHANGED), so the person reviews the new values', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose({ nofollow: true });
    wix.s.draft = [OG, CUSTOM, ROBOTS_OWN('noindex')];
    wix.s.published = clone(wix.s.draft);
    const done = await approveAndRun(change);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'LIVE_VALUE_CHANGED');
    assert.equal(wix.s.setCalls.length, 0);
  });

  test('bad values are refused before anything is written; the any-page tool cannot change indexing', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    for (const url of ['/shop', 'javascript:alert(1)', 'https://www.vibrant.example/#top', 'https://user:pw@www.vibrant.example/', ' https://www.vibrant.example/', 'ftp://www.vibrant.example/', 'https://localhost/']) {
      await assert.rejects(propose({ canonical: { mode: 'custom', url } }), (e) => e.code === 'INVALID_CANONICAL', url);
    }
    await assert.rejects(propose({ canonical: { mode: 'something' } }), (e) => e.code === 'INVALID_CANONICAL');
    await assert.rejects(propose({ noindex: 'yes' }), (e) => e.code === 'VALUE_OUT_OF_BOUNDS');
    const pageWriter = createWixPageSeoWriter({ api: wix.api, fetchHtml: wix.fetchHtml });
    assert.throws(() => pageWriter.validate({ noindex: true }), (e) => e.code === 'FIELD_NOT_SUPPORTED');
    assert.equal(wix.s.setCalls.length, 0);
  });
});

describe('wixService: homepage indexing read + propose', () => {
  test('readHomepageSeo returns live + saved canonical/robots, their sources, the header and plain-language notes', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    const fake = makeWix();
    fake.s.responseHeaders = { 'x-robots-tag': 'nofollow' };
    const service = createWixService({ api: fake.api, fetchHtml: fake.fetchHtml, ChangeModel: async () => AgentChange });
    await service.connect({ projectId: PROJECT, userId: USER, siteId: SITE_ID, apiKey: KEY });
    await service.testConnection(PROJECT);
    const seo = await service.readHomepageSeo(PROJECT);
    assert.deepEqual(seo.indexing.saved, { canonical: HOME, canonicalSource: 'inherited', robots: 'index, follow, max-image-preview:large', robotsSource: 'inherited', noindex: false, nofollow: false });
    assert.equal(seo.indexing.live.canonical, HOME);
    assert.equal(seo.indexing.live.nofollow, true, 'the header counts');
    assert.equal(seo.indexing.live.metaNofollow, false);
    assert.equal(seo.indexing.live.xRobotsTag, 'nofollow');
    assert.deepEqual(seo.indexing.notes.map((n) => n.code), ['CANONICAL_INHERITED', 'ROBOTS_INHERITED', 'ROBOTS_HEADER']);
    assert.ok(!JSON.stringify(seo).includes(KEY));
  });

  test('proposeHomepageSeo sends only the controls that were changed; Test Connection still matches a homepage with a custom canonical', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    const fake = makeWix({ draft: [OG, CANONICAL_OWN('https://www.vibrant.example/shop')] });
    const writer = createWixHomepageSeoWriter({ api: fake.api, fetchHtml: fake.fetchHtml, verifyAttempts: 1, sleepFn: async () => {} });
    const change = createChangeService({
      writers: { wix_homepage_seo: writer },
      siteContext: async () => ({ platform: 'wix', connection: { status: 'connected', homepage: { item_id: ITEM, url: HOME } }, credentials: { apiKey: KEY, siteId: SITE_ID }, bridge: null }),
      holder: 'test', log: { info() {} },
    });
    const service = createWixService({ api: fake.api, fetchHtml: fake.fetchHtml, ChangeModel: async () => AgentChange, changeService: async () => change });
    await service.connect({ projectId: PROJECT, userId: USER, siteId: SITE_ID, apiKey: KEY });
    const status = await service.testConnection(PROJECT);
    assert.equal(status.homepage.itemId, ITEM, 'matched by the homepage HTML even though its canonical points elsewhere');
    const { change: proposed } = await service.proposeHomepageSeo({ projectId: PROJECT, title: null, description: null, canonical: null, noindex: true, nofollow: null });
    assert.deepEqual(proposed.after.changed, ['noindex']);
    assert.equal(proposed.reason, 'Edited in Odito: new SEO settings for the Wix homepage.');
  });
});
