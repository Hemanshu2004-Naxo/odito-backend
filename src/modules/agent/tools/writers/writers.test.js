import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import axios from 'axios';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { __setResolverForTests } from '../../../external_integration/net/wordPressHttp.js';
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';
import { buildFaqPageJsonLd, sanitizeFaqPairs } from '../../../tasks/service/faqSchema.js';
import { createSeoFieldWriter } from './seoFieldWriters.js';
import { createFaqSchemaWriter } from './faqSchemaWriter.js';
import { createImageAltWriter } from './imageAltWriter.js';
import { createWriters } from './index.js';
import { WriterError } from '../writerContract.js';
import AgentChange from '../../model/AgentChange.js';
import { createChangeService } from '../../service/changeService.js';

/**
 * Writers tested through the REAL Bridge service, wpRequest and the SSRF-guarded transport. Only axios.request and DNS
 * are replaced: a fake WordPress with the Odito SEO Bridge 1.7.0 answers in-process. No request leaves the process.
 */
__setResolverForTests(async () => [{ address: '93.184.216.34', family: 4 }]);

const SITE_URL = 'https://shop.example';
const connection = { site_url: SITE_URL, username: 'agent-test', application_password: 'test-only-not-a-secret' };
const site = (version = '1.7.0', projectId = new mongoose.Types.ObjectId()) => ({ projectId: String(projectId), connection, bridge: { installed: true, version } });
const PAGE = `${SITE_URL}/services`;
const resolvePage = async () => ({ postId: 42, postType: 'pages' });
const ALLOWED_FIELDS = ['title', 'meta_description', 'canonical', 'robots']; // the plugin's Security::SUPPORTED_FIELDS

// ── fake WordPress + Bridge 1.7.0 ──────────────────────────────────────────────────────────────────────────────────
let wp;
function freshWp() {
  return {
    seo: { 42: { title: 'Old services title', meta_description: '', canonical: '', robots: '' } },
    faq: {},
    media: { 7: { alt: '', file: '2026/11/team-photo.jpg' } },
    requests: [],
    failNext: null, // { status, data } or an Error to throw
  };
}
const ok = (data) => ({ status: 200, data, headers: {} });
const wpError = (status, code, message, extra = {}) => ({ status, data: { code, message, data: { status, ...extra } }, headers: {} });
function fakeWordPress(config) {
  const url = new URL(config.url);
  const method = String(config.method || 'GET').toUpperCase();
  const body = config.data || {};
  wp.requests.push({ method, path: url.pathname, body, auth: config.headers?.Authorization });
  if (wp.failNext) { const f = wp.failNext; wp.failNext = null; if (f instanceof Error) throw f; return { headers: {}, ...f }; }
  let m;
  if ((m = url.pathname.match(/^\/wp-json\/odito\/v1\/seo\/(\d+)$/))) {
    const post = wp.seo[m[1]];
    if (!post) return wpError(404, 'rest_post_invalid_id', 'Invalid post.');
    if (method === 'GET') return ok({ postId: Number(m[1]), provider: 'rank_math', fields: { ...post } });
    if (method === 'PUT') {
      if (!ALLOWED_FIELDS.includes(body.field)) return wpError(422, 'odito_field_unsupported', 'This field is not supported by the Odito SEO Bridge.');
      if (typeof body.value !== 'string') return wpError(400, 'odito_invalid_value', 'A string value is required.');
      if ('expected' in body) {
        const current = typeof post[body.field] === 'string' ? post[body.field] : '';
        if (current !== body.expected) return wpError(409, 'odito_conflict', 'changed', { reason: 'expected_mismatch', current });
      }
      post[body.field] = body.value;
      return ok({ postId: Number(m[1]), provider: 'rank_math', field: body.field, value: body.value });
    }
  }
  if ((m = url.pathname.match(/^\/wp-json\/odito\/v1\/faq-schema\/(\d+)$/))) {
    const id = m[1];
    if (method === 'PUT') {
      const pairs = (body.schema?.mainEntity || []).map((q) => ({ question: q.name, answer: q.acceptedAnswer?.text }));
      if (!pairs.length) return wpError(400, 'odito_invalid_value', 'A valid FAQPage schema is required.');
      wp.faq[id] = pairs;
    }
    if (method === 'DELETE') delete wp.faq[id];
    const pairs = wp.faq[id];
    return ok({ postId: Number(id), exists: !!pairs, schema: pairs ? buildFaqPageJsonLd(pairs) : null });
  }
  if ((m = url.pathname.match(/^\/wp-json\/odito\/v1\/media\/(\d+)\/alt$/))) {
    const media = wp.media[m[1]];
    if (!media) return wpError(404, 'odito_not_found', 'No such attachment.');
    if (method === 'PUT') {
      if (body.expectedFile !== media.file) return wpError(409, 'odito_conflict', 'changed', { reason: 'target_changed' });
      if (body.expected !== media.alt) return wpError(409, 'odito_conflict', 'changed', { reason: 'expected_mismatch' });
      media.alt = body.value;
    }
    return ok({ id: Number(m[1]), alt: media.alt, file: media.file, operation: { id: 'op', atomic: true, attempts: 1 } });
  }
  return wpError(404, 'rest_no_route', 'No route was found matching the URL and request method.');
}
beforeEach(() => { wp = freshWp(); mock.method(axios, 'request', async (config) => fakeWordPress(config)); });
afterEach(() => mock.restoreAll());

const refusedWith = (code) => (e) => e instanceof WriterError && e.kind === 'refused' && e.code === code;

// ── meta title / meta description / canonical ──────────────────────────────────────────────────────────────────────
describe('SEO field writers (Bridge /seo/{postId})', () => {
  const title = createSeoFieldWriter('meta_title', { resolvePage });
  const description = createSeoFieldWriter('meta_description', { resolvePage });
  const canonical = createSeoFieldWriter('canonical', { resolvePage });

  test('resolveTarget: page URL -> WordPress page, field fixed by the tool', async () => {
    assert.deepEqual(await title.resolveTarget(site(), { url: PAGE, field: 'robots' }), { type: 'page', id: 42, url: PAGE, field: 'title' });
    assert.deepEqual(await description.resolveTarget(site(), { url: PAGE }), { type: 'page', id: 42, url: PAGE, field: 'meta_description' });
  });

  test('read: the exact stored value; an empty field reads as null', async () => {
    const target = await title.resolveTarget(site(), { url: PAGE });
    assert.equal(await title.readLive(site(), target), 'Old services title');
    assert.equal(await description.readLive(site(), { ...target, field: 'meta_description' }), null);
  });

  test('validate: bounds title 10-70 / description 50-320, and values WordPress would alter are refused', () => {
    assert.throws(() => title.validate('Too short'), refusedWith('VALUE_OUT_OF_BOUNDS'));
    assert.throws(() => title.validate('x'.repeat(71)), refusedWith('VALUE_OUT_OF_BOUNDS'));
    assert.doesNotThrow(() => title.validate('SEO Services in Mumbai | Shop'));
    assert.throws(() => title.validate('SEO <b>Services</b> in Mumbai'), refusedWith('VALUE_NOT_STORABLE_AS_IS'));
    assert.throws(() => title.validate('SEO  Services in Mumbai'), refusedWith('VALUE_NOT_STORABLE_AS_IS'));
    assert.throws(() => title.validate(' SEO Services in Mumbai'), refusedWith('VALUE_NOT_STORABLE_AS_IS'));
    assert.throws(() => description.validate('Short description.'), refusedWith('VALUE_OUT_OF_BOUNDS'));
    assert.throws(() => description.validate('d'.repeat(321)), refusedWith('VALUE_OUT_OF_BOUNDS'));
    assert.doesNotThrow(() => description.validate('We plan, build and grow search visibility for local businesses across Mumbai.'));
  });

  test('validate canonical: on the project\'s own site, plain http(s), no fragment, no percent-encoding', () => {
    const s = site();
    assert.doesNotThrow(() => canonical.validate(`${SITE_URL}/services/`, s));
    assert.doesNotThrow(() => canonical.validate('https://www.shop.example/services/', s));
    assert.throws(() => canonical.validate('https://other.example/services/', s), refusedWith('CANONICAL_OFF_SITE'));
    assert.throws(() => canonical.validate(`${SITE_URL}/services/#top`, s), refusedWith('INVALID_CANONICAL'));
    assert.throws(() => canonical.validate('javascript:alert(1)', s), refusedWith('INVALID_CANONICAL'));
    assert.throws(() => canonical.validate(`${SITE_URL}/our%20services/`, s), refusedWith('VALUE_NOT_STORABLE_AS_IS'));
  });

  test('write on Bridge 1.6.x: read-then-write (no expected sent); verify by reading back', async () => {
    const s = site('1.6.0');
    const target = await title.resolveTarget(s, { url: PAGE });
    assert.equal(title.conditionalWrites(s), false);
    await title.write(s, target, 'SEO Services in Mumbai | Shop', { expected: 'Old services title', conditional: title.conditionalWrites(s) });
    const put = wp.requests.find((r) => r.method === 'PUT');
    assert.deepEqual(put.body, { field: 'title', value: 'SEO Services in Mumbai | Shop' });
    assert.equal(await title.readLive(s, target), 'SEO Services in Mumbai | Shop');
  });

  test('write on Bridge 1.7.0: compare-and-set; a changed value is a conflict and nothing is written', async () => {
    const s = site('1.7.0');
    const target = await title.resolveTarget(s, { url: PAGE });
    assert.equal(title.conditionalWrites(s), true);
    wp.seo[42].title = 'Edited by a person meanwhile';
    await assert.rejects(title.write(s, target, 'SEO Services in Mumbai | Shop', { expected: 'Old services title', conditional: true }), (e) => e instanceof WriterError && e.kind === 'conflict');
    assert.equal(wp.seo[42].title, 'Edited by a person meanwhile');
    assert.equal(wp.requests.at(-1).body.expected, 'Old services title');
  });

  test('restore: back to the exact previous value; an absent value is restored as empty (reads null again)', async () => {
    const s = site('1.7.0');
    const target = { type: 'page', id: 42, url: PAGE, field: 'meta_description' };
    const value = 'We plan, build and grow search visibility for local businesses across Mumbai.';
    await description.write(s, target, value, { expected: null, conditional: true });
    assert.equal(wp.requests.at(-1).body.expected, '', 'absent is compared as ""');
    await description.restore(s, target, null, { expected: value, conditional: true });
    assert.equal(wp.seo[42].meta_description, '');
    assert.equal(await description.readLive(s, target), null);
  });

  test('the Bridge refuses a field outside its allow-list (422 -> refused), and no writer can name another field', async () => {
    await assert.rejects(
      (async () => { try { await oditoSeoBridgeService.writeSeoField(connection, 42, 'post_content', 'x'); } catch (e) { const { toWriterError } = await import('./common.js'); throw toWriterError(e); } })(),
      (e) => e instanceof WriterError && e.kind === 'refused' && e.code === 'FIELD_NOT_WRITABLE',
    );
    assert.throws(() => createSeoFieldWriter('robots'), /Unknown SEO field tool/);
    assert.throws(() => createSeoFieldWriter('meta_title', { bridge: { SUPPORTED_FIELDS: ['meta_description'] } }), /not in the Bridge allow-list/);
    wp.requests = []; // from here on: only what a writer sends
    const target = await title.resolveTarget(site(), { url: PAGE, field: 'post_content' });
    await title.write(site('1.6.0'), target, 'SEO Services in Mumbai | Shop', { conditional: false });
    assert.equal(wp.requests.filter((r) => r.method === 'PUT').length, 1);
    assert.ok(wp.requests.filter((r) => r.method === 'PUT').every((r) => ALLOWED_FIELDS.includes(r.body.field)));
  });

  test('error kinds: dropped connection and 5xx are uncertain; 403 is refused', async () => {
    const s = site('1.6.0');
    const target = await title.resolveTarget(s, { url: PAGE });
    wp.failNext = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    await assert.rejects(title.write(s, target, 'SEO Services in Mumbai | Shop', { conditional: false }), (e) => e.kind === 'uncertain');
    wp.failNext = { status: 500, data: { code: 'odito_write_failed', message: 'x' } };
    await assert.rejects(title.write(s, target, 'SEO Services in Mumbai | Shop', { conditional: false }), (e) => e.kind === 'uncertain');
    wp.failNext = { status: 403, data: { code: 'rest_forbidden', message: 'no' } };
    await assert.rejects(title.write(s, target, 'SEO Services in Mumbai | Shop', { conditional: false }), (e) => e.kind === 'refused' && e.code === 'PERMISSION_DENIED');
  });

  test('every request carries the connection\'s Basic auth and goes only to the connected site', async () => {
    await title.readLive(site(), { type: 'page', id: 42, url: PAGE, field: 'title' });
    assert.match(wp.requests[0].auth, /^Basic /);
    assert.ok(wp.requests.every((r) => r.path.startsWith('/wp-json/odito/v1/')));
  });
});

// ── FAQ schema ──────────────────────────────────────────────────────────────────────────────────────────────────────
describe('FAQ schema writer (Bridge /faq-schema/{postId})', () => {
  const VISIBLE = [
    { question: 'How long does SEO take?', answer: 'Most sites see results in three to six months.' },
    { question: 'Do you offer local SEO?', answer: 'Yes, for businesses in and around Mumbai.' },
  ];
  const faq = createFaqSchemaWriter({ resolvePage, pageFaqPairs: async () => sanitizeFaqPairs(VISIBLE) });
  const target = { type: 'page', id: 42, url: PAGE, field: 'faq_schema' };

  test('validate: only pairs the page shows; plain text only; 1-50 pairs', async () => {
    await assert.doesNotReject(faq.validate([VISIBLE[0]], site(), target));
    await assert.rejects(faq.validate([{ question: 'Is it free?', answer: 'Yes.' }], site(), target), refusedWith('FAQ_NOT_ON_PAGE'));
    await assert.rejects(faq.validate([{ question: '<b>How long does SEO take?</b>', answer: VISIBLE[0].answer }], site(), target), refusedWith('VALUE_NOT_STORABLE_AS_IS'));
    await assert.rejects(faq.validate([], site(), target), refusedWith('VALUE_OUT_OF_BOUNDS'));
  });

  test('read / write / verify / restore an EXISTING FAQ (Bridge 1.5.0 is enough)', async () => {
    wp.faq[42] = [VISIBLE[0]];
    assert.equal(faq.minBridgeVersion({ before: [VISIBLE[0]], after: VISIBLE }), '1.5.0');
    assert.deepEqual(await faq.readLive(site(), target), [VISIBLE[0]]);
    await faq.write(site(), target, VISIBLE, {});
    assert.ok(faq.equals(await faq.readLive(site(), target), VISIBLE));
    await faq.restore(site(), target, [VISIBLE[0]], {});
    assert.deepEqual(await faq.readLive(site(), target), [VISIBLE[0]]);
  });

  test('adding an FAQ where none existed needs Bridge 1.7.0, and its undo DELETEs it', async () => {
    assert.equal(await faq.readLive(site(), target), null);
    assert.equal(faq.minBridgeVersion({ before: null, after: VISIBLE }), '1.7.0');
    await faq.write(site(), target, VISIBLE, {});
    await faq.restore(site(), target, null, {});
    assert.equal(wp.requests.at(-1).method, 'DELETE');
    assert.equal(await faq.readLive(site(), target), null);
  });
});

// ── image alt ───────────────────────────────────────────────────────────────────────────────────────────────────────
describe('image alt writer (Bridge /media/{id}/alt, compare-and-set)', () => {
  const alt = createImageAltWriter();
  const IMG = `${SITE_URL}/wp-content/uploads/2026/11/team-photo.jpg`;

  test('resolveTarget records the attachment file; validate uses the Task flow rules', async () => {
    assert.deepEqual(await alt.resolveTarget(site(), { attachmentId: 7, url: IMG }), { type: 'attachment', id: 7, url: IMG, field: 'alt', file: '2026/11/team-photo.jpg' });
    await assert.rejects(alt.resolveTarget(site(), { attachmentId: 'abc', url: IMG }), refusedWith('INVALID_TARGET'));
    assert.throws(() => alt.validate('image'), refusedWith('VALUE_OUT_OF_BOUNDS'));
    assert.throws(() => alt.validate('team-photo.jpg'), refusedWith('VALUE_OUT_OF_BOUNDS'));
    assert.throws(() => alt.validate('Our  team at the Mumbai office'), refusedWith('VALUE_NOT_STORABLE_AS_IS'));
    assert.doesNotThrow(() => alt.validate('Our team at the Mumbai office'));
  });

  test('write is always conditional on the alt AND the file; restore puts the original back', async () => {
    const target = await alt.resolveTarget(site(), { attachmentId: 7, url: IMG });
    assert.equal(await alt.readLive(site(), target), '');
    await alt.write(site(), target, 'Our team at the Mumbai office', { expected: '' });
    assert.deepEqual(wp.requests.at(-1).body, { value: 'Our team at the Mumbai office', expected: '', expectedFile: '2026/11/team-photo.jpg' });
    assert.equal(await alt.readLive(site(), target), 'Our team at the Mumbai office');
    await alt.restore(site(), target, '', { expected: 'Our team at the Mumbai office' });
    assert.equal(wp.media[7].alt, '');
  });

  test('a human edit or a replaced file is a conflict and nothing is written', async () => {
    const target = await alt.resolveTarget(site(), { attachmentId: 7, url: IMG });
    wp.media[7].alt = 'Edited by a person';
    await assert.rejects(alt.write(site(), target, 'Our team at the Mumbai office', { expected: '' }), (e) => e.kind === 'conflict');
    wp.media[7] = { alt: '', file: '2026/12/other.jpg' };
    await assert.rejects(alt.write(site(), target, 'Our team at the Mumbai office', { expected: '' }), (e) => e.kind === 'conflict');
    assert.equal(wp.media[7].alt, '');
  });
});

// ── through the change service, end to end (real writers, fake WordPress, throwaway MongoDB) ──────────────────────
dotenv.config();
const DB_NAME = `odito_agentwriters_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
});

describe('change service + real writers (every v1 write type can be undone)', () => {
  const PROJECT = new mongoose.Types.ObjectId();
  const USER = new mongoose.Types.ObjectId();
  const VISIBLE = [{ question: 'How long does SEO take?', answer: 'Most sites see results in three to six months.' }];
  const svcFor = (version) => createChangeService({
    writers: createWriters({ resolvePage, pageFaqPairs: async () => sanitizeFaqPairs(VISIBLE) }),
    siteContext: async () => site(version, PROJECT),
    log: { info() {} },
  });
  const cases = [
    { tool: 'meta_title', target: { url: PAGE }, after: 'SEO Services in Mumbai | Shop', read: () => wp.seo[42].title, before: 'Old services title' },
    { tool: 'meta_description', target: { url: PAGE }, after: 'We plan, build and grow search visibility for local businesses across Mumbai.', read: () => wp.seo[42].meta_description, before: '' },
    { tool: 'canonical', target: { url: PAGE }, after: `${SITE_URL}/services/`, read: () => wp.seo[42].canonical, before: '' },
    { tool: 'faq_schema', target: { url: PAGE }, after: VISIBLE, read: () => wp.faq[42] ?? null, before: null },
    { tool: 'image_alt', target: { attachmentId: 7, url: `${SITE_URL}/wp-content/uploads/2026/11/team-photo.jpg` }, after: 'Our team at the Mumbai office', read: () => wp.media[7].alt, before: '' },
  ];
  for (const c of cases) {
    test(`${c.tool}: propose -> approve -> execute (verified) -> undo (rolled_back, exact before restored)`, async (t) => {
      if (!mongoAvailable) return t.skip('local MongoDB not reachable');
      const svc = svcFor('1.7.0');
      const { change } = await svc.propose({ projectId: PROJECT, tool: c.tool, target: c.target, after: c.after, proposedBy: { kind: 'test' } });
      await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
      const executed = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
      assert.equal(executed.status, 'verified', `${c.tool}: ${executed.error?.code || ''}`);
      assert.deepEqual(c.read(), c.after);
      const undone = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
      assert.equal(undone.status, 'rolled_back');
      assert.equal(undone.rollback.ok, true);
      assert.deepEqual(c.read(), c.before);
    });
  }

  test('adding an FAQ on a Bridge older than 1.7.0 is refused at proposal (its undo would be impossible)', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    await assert.rejects(svcFor('1.6.0').propose({ projectId: PROJECT, tool: 'faq_schema', target: { url: PAGE }, after: VISIBLE, proposedBy: { kind: 'test' } }), (e) => e.code === 'BRIDGE_REQUIRED');
  });
});
