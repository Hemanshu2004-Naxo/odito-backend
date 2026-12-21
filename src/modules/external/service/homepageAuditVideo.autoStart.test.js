import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import HomepageAudit from '../model/HomepageAudit.js';
import HomepageAuditVideoService from './homepageAuditVideo.service.js';
import { patchHomepageAuditController, homepageAuditKeywordsController } from '../controller/externalController.js';

/**
 * Automatic Quick Audit video: Accessibility finishing (or failing) starts the video, keywords are loaded first,
 * and nothing here waits for PageSpeed. The model is mocked: NO database, NO DataForSEO call, NO render job.
 */

const ID = new mongoose.Types.ObjectId().toString();
const USER = new mongoose.Types.ObjectId();

const query = (doc) => ({ select() { return this; }, lean: async () => doc });
const mockRes = () => ({
  statusCode: 200, body: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.body = p; return this; },
});

let audit;          // what findById returns
let findCalls;      // projections asked for
let initiateCalls;
let logged;

beforeEach(() => {
  delete process.env.HOMEPAGE_VIDEO_AUTO;
  audit = { _id: ID, url: 'localhost', user_id: USER, snapshot: {} };
  findCalls = [];
  initiateCalls = [];
  logged = [];
  mock.method(HomepageAudit, 'findById', (id, proj) => { findCalls.push(proj ?? null); return query(audit); });
  mock.method(HomepageAudit, 'updateOne', async () => ({}));
  mock.method(HomepageAudit, 'findByIdAndUpdate', async () => audit);
  mock.method(HomepageAuditVideoService, 'initiate', async (id, userId) => {
    initiateCalls.push({ id, userId });
    return { existing: false, status: 'PENDING', jobId: 'job1' };
  });
  for (const level of ['log', 'warn', 'error']) mock.method(console, level, (...a) => { logged.push(a.join(' ')); });
});

afterEach(() => mock.restoreAll());

describe('HomepageAuditVideoService.autoStart', () => {
  test('HOMEPAGE_VIDEO_AUTO=off: does nothing', async () => {
    process.env.HOMEPAGE_VIDEO_AUTO = 'off';
    assert.equal(await HomepageAuditVideoService.autoStart(ID), null);
    assert.equal(findCalls.length, 0);
    assert.equal(initiateCalls.length, 0);
  });

  test('invalid id or missing audit: does nothing', async () => {
    assert.equal(await HomepageAuditVideoService.autoStart('nope'), null);
    audit = null;
    assert.equal(await HomepageAuditVideoService.autoStart(ID), null);
    assert.equal(initiateCalls.length, 0);
  });

  test('keywords already saved: starts the video for the audit owner, no keyword lookup needed', async () => {
    audit.snapshot = { top_keywords: { result: { items: [] } } };
    const out = await HomepageAuditVideoService.autoStart(ID, { address: 'Pune, Maharashtra, India' });
    assert.equal(out.status, 'PENDING');
    assert.deepEqual(initiateCalls, [{ id: ID, userId: USER }]);
    assert.equal(HomepageAudit.updateOne.mock.callCount(), 0, 'saved keywords are not bought or written again');
  });

  test('keywords cannot be loaded: the video still starts, the failure is logged', async () => {
    audit.url = 'localhost'; // not a domain -> INVALID_TARGET before any provider call
    await HomepageAuditVideoService.autoStart(ID);
    assert.equal(initiateCalls.length, 1);
    assert.ok(logged.some((l) => l.includes('Keywords not loaded') && l.includes('INVALID_TARGET')));
  });

  test('video already rendered or rendering: no keyword lookup, initiate answers with the existing video', async () => {
    for (const status of ['RENDERED', 'PENDING', 'PROCESSING']) {
      findCalls = [];
      initiateCalls = [];
      audit.video = { status, jobId: 'j' };
      await HomepageAuditVideoService.autoStart(ID);
      assert.equal(findCalls.length, 1, `${status}: only the status read`);
      assert.equal(initiateCalls.length, 1);
    }
  });
});

describe('PATCH /external/homepage-audit/:id starts the video after Accessibility', () => {
  let autoCalls;
  beforeEach(() => {
    autoCalls = [];
    mock.method(HomepageAuditVideoService, 'autoStart', async (id, opts) => { autoCalls.push({ id, opts }); return null; });
  });

  const patch = async (body) => {
    const res = mockRes();
    await patchHomepageAuditController({ params: { id: ID }, body }, res);
    return res;
  };

  test('accessibility completed: saves, answers 200, starts the video with the address', async () => {
    const res = await patch({ type: 'accessibility', accessibility_metrics: { status: 'completed', score: 80 }, address: 'Pune, India' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(autoCalls, [{ id: ID, opts: { address: 'Pune, India' } }]);
    const [, update] = HomepageAudit.findByIdAndUpdate.mock.calls[0].arguments;
    assert.equal(update.$set['snapshot.accessibility_metrics'].status, 'completed');
    assert.equal('snapshot.address' in update.$set, false, 'the address is not written into the snapshot');
  });

  test('accessibility failed: also starts the video (it says Accessibility is not measured)', async () => {
    await patch({ type: 'accessibility', accessibility_metrics: { status: 'failed' } });
    assert.deepEqual(autoCalls, [{ id: ID, opts: { address: null } }]);
  });

  test('performance or local SEO results never start the video', async () => {
    await patch({ type: 'performance', performance_score: 50 });
    await patch({ type: 'local_seo', google_business_presence: true });
    assert.equal(autoCalls.length, 0);
  });

  test('a failing auto start does not change the 200 answer', async () => {
    HomepageAuditVideoService.autoStart.mock.mockImplementation(async () => { throw new Error('boom'); });
    const res = await patch({ type: 'accessibility', accessibility_metrics: { status: 'completed' } });
    assert.equal(res.statusCode, 200);
    await new Promise((r) => setImmediate(r));
    assert.ok(logged.some((l) => l.includes('Auto video start failed') && l.includes('boom')));
  });

  test('audit not found: 404 and no video', async () => {
    HomepageAudit.findByIdAndUpdate.mock.mockImplementation(async () => null);
    const res = await patch({ type: 'accessibility', accessibility_metrics: { status: 'completed' } });
    assert.equal(res.statusCode, 404);
    assert.equal(autoCalls.length, 0);
  });
});

describe('GET /external/homepage-audit/:id/keywords (shared helper)', () => {
  const get = async (query = {}) => {
    const res = mockRes();
    await homepageAuditKeywordsController({ params: { id: ID }, query }, res);
    return res;
  };

  test('saved keywords come back without a provider call', async () => {
    audit.snapshot = { top_keywords: { target: 'x.com', result: { items: [1] } } };
    const res = await get();
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.target, 'x.com');
  });

  test('not a domain: 422 INVALID_TARGET', async () => {
    const res = await get();
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.code, 'INVALID_TARGET');
  });

  test('missing audit: 404', async () => {
    audit = null;
    assert.equal((await get()).statusCode, 404);
  });
});
