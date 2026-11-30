import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createToolRegistry } from '../registry.js';
import { createProposeTools } from './proposeTools.js';
import { forbiddenFieldsCheck, createSchemaCheck, createUrlCheck, createRunCapCheck, createLimitsCheck, createBridgeVersionCheck } from '../validation.js';
import { wrapSiteText, isWrapped } from '../siteText.js';
import { refusal } from '../refusal.js';
import { ChangeError } from '../../service/changeService.js';

// No database, WordPress or Google: a recording fake change service and fake crawl / image identity.
const zero = { callsInRun: async () => 0, proposalsSince: async () => 0, userCallsSince: async () => 0 };
const ctx = (over = {}) => Object.freeze({
  projectId: '64b00000000000000000000a',
  userId: '64a00000000000000000000a',
  runId: '64c00000000000000000000c',
  project: Object.freeze({ id: '64b00000000000000000000a', mainUrl: 'https://shop.example', industry: null, ...(over.project || {}) }),
  plan: Object.freeze({ id: null }),
  connections: Object.freeze({
    wordpress: Object.freeze({ connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0', ...(over.wordpress || {}) }),
    searchConsole: Object.freeze({ connected: false, siteUrl: null }),
    businessProfile: Object.freeze({ connected: false }),
  }),
});

function fakeService({ fail = null, before = 'Old title here' } = {}) {
  const calls = [];
  return {
    calls,
    async propose(args) {
      calls.push(args);
      if (fail) throw fail;
      return {
        created: true,
        change: {
          _id: '65d00000000000000000000d', status: 'proposed', before, after: args.after, expiresAt: new Date('2026-12-02T00:00:00Z'),
          target: { field: { meta_title: 'title', faq_schema: 'faq_schema', image_alt: 'alt' }[args.tool] || args.tool, url: args.target.url },
          review: { humanRequired: args.review?.humanRequired === true, note: args.review?.note ?? null },
          fingerprint: 'internal-fingerprint', openKey: 'x', history: [],
        },
      };
    },
  };
}

const IMAGES = [
  { src: 'https://shop.example/wp-content/uploads/cat-300x200.jpg', srcset_urls: ['https://shop.example/wp-content/uploads/cat.jpg'], alt: '', wp_attachment_id: 12 },
  { src: 'https://shop.example/wp-content/uploads/dog.jpg', alt: null },
];

function registry({ svc = fakeService(), crawl = { images: IMAGES }, identity = async (c, snap) => ({ status: 'resolved', attachmentId: snap.wpAttachmentId ?? 34 }), resolvePage = async (c, url) => ({ type: 'page', id: 42, url }), proposalsSince = async () => 0 } = {}) {
  const seen = { resolved: [], identity: [] };
  const tools = createProposeTools({
    changeService: async () => svc,
    findCrawledPage: async () => crawl,
    resolveAttachment: async (c, snap) => { seen.identity.push(snap); return identity(c, snap); },
  });
  const reg = createToolRegistry({
    tools,
    policyStore: { getPolicies: async () => new Map() },
    inputChecks: [createRunCapCheck({ counters: zero }), forbiddenFieldsCheck, createSchemaCheck()],
    checks: [
      createBridgeVersionCheck(),
      createUrlCheck({ resolvePage: async (c, url) => { seen.resolved.push(url); return resolvePage(c, url); } }),
      createLimitsCheck({ counters: { ...zero, proposalsSince }, getAllowance: () => ({ allowed: true, monthlyToolCalls: null }) }),
    ],
    finish: (c, def, r) => wrapSiteText(r, def.siteTextFields),
  });
  return { reg, svc, seen };
}
const parse = (r) => JSON.parse(r.content);
const REASON = 'The current title is 91 characters and gets cut off in search results.';

describe('listing and policy', () => {
  test('all five propose tools need the Bridge; none is listed without it', async () => {
    const { reg } = registry();
    const names = (await reg.listTools(ctx())).map((t) => t.name);
    assert.deepEqual(names, ['propose_canonical', 'propose_faq_schema', 'propose_image_alt', 'propose_meta_description', 'propose_meta_title']);
    assert.deepEqual(await reg.listTools(ctx({ wordpress: { bridgeInstalled: false } })), []);
  });
  test('a tool set to "never" is hidden and refused', async () => {
    const svc = fakeService();
    const reg = createToolRegistry({ tools: createProposeTools({ changeService: async () => svc }), policyStore: { getPolicies: async () => new Map([['propose_meta_title', 'never']]) } });
    assert.ok(!(await reg.listTools(ctx())).some((t) => t.name === 'propose_meta_title'));
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { pageUrl: 'https://shop.example/', value: 'A good new title', reason: REASON })).code, 'TOOL_DISABLED');
    assert.equal(svc.calls.length, 0);
  });
});

describe('propose_meta_title / description / canonical', () => {
  test('calls changeService.propose with the agent as proposer, the normalized URL, the value and the reason', async () => {
    const { reg, svc } = registry();
    const r = await reg.runTool(ctx(), 'propose_meta_title', { pageUrl: 'https://shop.example/about#top', value: 'About Shop Example', reason: REASON });
    assert.equal(r.code, 'OK');
    assert.deepEqual(svc.calls, [{
      projectId: ctx().projectId, tool: 'meta_title', target: { url: 'https://shop.example/about' }, after: 'About Shop Example',
      reason: REASON, review: null, runId: '64c00000000000000000000c', proposedBy: { kind: 'agent', model: null, runId: '64c00000000000000000000c' },
    }]);
    const out = parse(r);
    assert.deepEqual(Object.keys(out).sort(), ['after', 'before', 'changeId', 'created', 'expiresAt', 'field', 'pageUrl', 'status'].sort());
    assert.equal(out.status, 'proposed');
    assert.ok(isWrapped(out.before) && isWrapped(out.after));
    assert.doesNotMatch(r.content, /internal-fingerprint|openKey/);
  });

  test('a run id that is not an ObjectId is refused as INVALID_CONTEXT, before any check or service runs', async () => {
    const input = { pageUrl: 'https://shop.example/', value: 'x'.repeat(60), reason: REASON };
    for (const runId of ['run-abc', '123456789012', '64c00000000000000000000z', 42, '']) {
      const { reg, svc, seen } = registry();
      const r = await reg.runTool(Object.freeze({ ...ctx(), runId }), 'propose_meta_description', input);
      assert.equal(r.code, 'INVALID_CONTEXT', String(runId));
      assert.equal(svc.calls.length + seen.resolved.length, 0);
    }
    // No run id at all is allowed (stored as null); a valid one is stored as is.
    const none = registry();
    assert.equal((await none.reg.runTool(Object.freeze({ ...ctx(), runId: null }), 'propose_meta_description', input)).code, 'OK');
    assert.equal(none.svc.calls[0].runId, null);
    const valid = registry();
    await valid.reg.runTool(ctx(), 'propose_meta_description', input);
    assert.equal(valid.svc.calls[0].runId, '64c00000000000000000000c');
  });

  test('refused before the change service: off-site, unresolvable or other-site page, missing reason, forbidden fields', async () => {
    const { reg, svc } = registry({ resolvePage: async (c, url) => { if (url.includes('/gone')) throw refusal('TARGET_NOT_FOUND'); if (url.includes('/sub')) throw refusal('TARGET_NOT_ON_SITE'); return { type: 'page', id: 1, url }; } });
    const ok = { pageUrl: 'https://shop.example/', value: 'A good new title', reason: REASON };
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { ...ok, pageUrl: 'https://evil.example/' })).code, 'TARGET_NOT_ON_SITE');
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { ...ok, pageUrl: 'https://shop.example/gone' })).code, 'TARGET_NOT_FOUND');
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { ...ok, pageUrl: 'https://blog.shop.example/sub' })).code, 'TARGET_NOT_ON_SITE');
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { pageUrl: ok.pageUrl, value: ok.value })).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { ...ok, reason: 'short' })).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { ...ok, approved: true })).code, 'FORBIDDEN_FIELD');
    assert.equal((await reg.runTool(ctx(), 'propose_meta_title', { ...ok, status: 'approved' })).code, 'FORBIDDEN_FIELD');
    assert.equal(svc.calls.length, 0);
  });

  test('change-service refusals keep their code; resolution and site failures are mapped', async () => {
    const run = async (fail) => registry({ svc: fakeService({ fail }) }).reg.runTool(ctx(), 'propose_meta_title', { pageUrl: 'https://shop.example/', value: 'Too short', reason: REASON });
    const bounds = await run(new ChangeError('VALUE_OUT_OF_BOUNDS', 422, 'Title must be 10-70 characters (it is 9).'));
    assert.equal(bounds.code, 'VALUE_OUT_OF_BOUNDS');
    assert.match(parse(bounds).error.message, /10-70/);
    assert.equal((await run(new ChangeError('NO_CHANGE', 409, 'The site already has this value.'))).code, 'NO_CHANGE');
    assert.equal((await run(new ChangeError('BRIDGE_REQUIRED', 422, 'needs 1.5.0'))).code, 'BRIDGE_REQUIRED');
    assert.equal((await run(new ChangeError('PAGE_NOT_RESOLVED', 422, 'x'))).code, 'TARGET_NOT_FOUND');
    const down = await run(new ChangeError('READ_FAILED', 502, 'The live value could not be read from the site.'));
    assert.equal(down.code, 'UPSTREAM_ERROR');
    assert.equal(parse(down).error.retryable, true);
  });

  test('the proposal cap applies (31st proposal in 15 minutes) before the change service runs', async () => {
    const { reg, svc } = registry({ proposalsSince: async () => 30 });
    const r = await reg.runTool(ctx(), 'propose_canonical', { pageUrl: 'https://shop.example/a', value: 'https://shop.example/b', reason: REASON });
    assert.equal(r.code, 'LIMIT_REACHED');
    assert.equal(svc.calls.length, 0);
  });
});

describe('propose_faq_schema', () => {
  const input = { pageUrl: 'https://shop.example/faq', pairs: [{ question: 'Do you ship abroad?', answer: 'Yes, to the EU.' }], reason: REASON };
  test('pairs passed through; 0 or 11 pairs refused; not medical: no review flag', async () => {
    const { reg, svc } = registry();
    const out = parse(await reg.runTool(ctx(), 'propose_faq_schema', input));
    assert.deepEqual(svc.calls[0].after, input.pairs);
    assert.equal(svc.calls[0].review, null);
    assert.equal(out.humanReviewRequired, false);
    assert.ok(isWrapped(out.after[0].question) && isWrapped(out.after[0].answer));
    assert.equal((await reg.runTool(ctx(), 'propose_faq_schema', { ...input, pairs: [] })).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'propose_faq_schema', { ...input, pairs: Array.from({ length: 11 }, (_, i) => ({ question: `Q${i}?`, answer: 'A.' })) })).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'propose_faq_schema', { ...input, pairs: [{ question: 'Q?', answer: 'A', extra: 1 }] })).code, 'INVALID_INPUT');
  });
  test('healthcare project: stored and returned as requiring human review', async () => {
    const { reg, svc } = registry();
    const out = parse(await reg.runTool(ctx({ project: { industry: 'healthcare' } }), 'propose_faq_schema', input));
    assert.equal(svc.calls[0].review.humanRequired, true);
    assert.match(svc.calls[0].review.note, /Medical content/);
    assert.equal(out.humanReviewRequired, true);
  });
});

describe('propose_image_alt', () => {
  const base = { pageUrl: 'https://shop.example/pets', value: 'A grey cat asleep on a sofa', reason: REASON };
  test('by attachmentId: the crawl image with that id is resolved and must match', async () => {
    const { reg, svc, seen } = registry();
    const r = await reg.runTool(ctx(), 'propose_image_alt', { ...base, attachmentId: 12 });
    assert.equal(r.code, 'OK');
    assert.equal(seen.identity[0].wpAttachmentId, 12);
    assert.deepEqual(svc.calls[0].target, { attachmentId: 12, url: 'https://shop.example/wp-content/uploads/cat-300x200.jpg' });
    assert.equal(parse(r).attachmentId, 12);
  });
  test('by imageUrl (any observed URL of the image, here a srcset entry)', async () => {
    const { reg, svc } = registry();
    const r = await reg.runTool(ctx(), 'propose_image_alt', { ...base, imageUrl: 'https://shop.example/wp-content/uploads/cat.jpg' });
    assert.equal(r.code, 'OK');
    assert.equal(svc.calls[0].target.attachmentId, 12);
  });
  test('both, neither, an image not on the page, an off-site image, an unresolvable or mismatched attachment: refused, nothing proposed', async () => {
    const { reg, svc } = registry();
    assert.equal((await reg.runTool(ctx(), 'propose_image_alt', { ...base, attachmentId: 12, imageUrl: 'https://shop.example/wp-content/uploads/cat.jpg' })).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'propose_image_alt', base)).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'propose_image_alt', { ...base, attachmentId: 99 })).code, 'TARGET_NOT_FOUND');
    assert.equal((await reg.runTool(ctx(), 'propose_image_alt', { ...base, imageUrl: 'https://shop.example/other.jpg' })).code, 'TARGET_NOT_FOUND');
    const unresolved = registry({ identity: async () => ({ status: 'unsupported', code: 'NOT_IN_MEDIA_LIBRARY', message: 'No media-library attachment lists this exact file.' }) });
    const r = await unresolved.reg.runTool(ctx(), 'propose_image_alt', { ...base, imageUrl: 'https://shop.example/wp-content/uploads/dog.jpg' });
    assert.equal(r.code, 'TARGET_NOT_FOUND');
    assert.match(parse(r).error.message, /media-library/);
    const mismatch = registry({ identity: async () => ({ status: 'resolved', attachmentId: 77 }) });
    assert.equal((await mismatch.reg.runTool(ctx(), 'propose_image_alt', { ...base, attachmentId: 12 })).code, 'TARGET_NOT_FOUND');
    assert.equal(svc.calls.length + unresolved.svc.calls.length + mismatch.svc.calls.length, 0);
  });
});

describe('propose_image_alt: images on another domain (CDN) are IMAGE_NOT_ON_SITE', () => {
  const base = { pageUrl: 'https://shop.example/pets', value: 'A grey cat asleep on a sofa', reason: REASON };
  test('imageUrl on a CDN: specific code and a message Claude can relay; refused before the page is resolved or anything read', async () => {
    const svc = fakeService();
    const { reg, seen } = registry({ svc });
    const r = await reg.runTool(ctx(), 'propose_image_alt', { ...base, imageUrl: 'https://cdn.example-images.net/wp-content/uploads/cat.jpg' });
    assert.equal(r.code, 'IMAGE_NOT_ON_SITE');
    const e = JSON.parse(r.content).error;
    assert.equal(e.field, 'imageUrl');
    assert.match(e.message, /another domain .*CDN.*changed in WordPress by hand/);
    assert.equal(seen.resolved.length + seen.identity.length + svc.calls.length, 0);
  });
  test('attachmentId whose crawled image is served from a CDN: the same code', async () => {
    const svc = fakeService();
    const { reg } = registry({ svc, crawl: { images: [{ src: 'https://cdn.example-images.net/wp-content/uploads/cat.jpg', wp_attachment_id: 12 }] } });
    const r = await reg.runTool(ctx(), 'propose_image_alt', { ...base, attachmentId: 12 });
    assert.equal(r.code, 'IMAGE_NOT_ON_SITE');
    assert.equal(JSON.parse(r.content).error.field, 'attachmentId');
    assert.equal(svc.calls.length, 0);
  });
  test('a malformed or credentialed image URL is still TARGET_NOT_ON_SITE (not a CDN case)', async () => {
    const { reg } = registry();
    for (const imageUrl of ['not a url', 'https://user:pw@shop.example/a.jpg', 'https://10.0.0.5/a.jpg']) {
      assert.equal((await reg.runTool(ctx(), 'propose_image_alt', { ...base, imageUrl })).code, 'TARGET_NOT_ON_SITE', imageUrl);
    }
  });
  test('page URLs on another domain are still TARGET_NOT_ON_SITE', async () => {
    const { reg } = registry();
    assert.equal((await reg.runTool(ctx(), 'propose_image_alt', { ...base, pageUrl: 'https://cdn.example-images.net/pets', attachmentId: 12 })).code, 'TARGET_NOT_ON_SITE');
  });
});
