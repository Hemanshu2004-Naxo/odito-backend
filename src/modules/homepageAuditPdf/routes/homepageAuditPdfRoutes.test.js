import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, startServer, fakePuppeteer, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Real routes, audit key check, service and database. Only Chrome is fake.
const REPORTS_DIR = path.resolve(import.meta.dirname, '../../../../reports'); // must stay <backend>/reports when files move

describe('Quick Audit PDF: /api/homepage-audit-pdf', () => {
  let api; let chrome; let HomepageAudit; let quickAuditKey;
  const made = [];

  before(async () => {
    chrome = await fakePuppeteer();
    await openDatabase();
    ({ quickAuditKey } = await import('../../../utils/signedAccess.js'));
    ({ default: HomepageAudit } = await import('../../external/model/HomepageAudit.js'));
    api = await startServer({ '/api/homepage-audit-pdf': (await import('./homepageAuditPdfRoutes.js')).default });
  });
  after(async () => {
    await api?.close();
    await closeDatabase();
    for (const f of made) fs.rmSync(f, { force: true });
    assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
  });
  beforeEach(() => { Object.assign(chrome, { launches: 0, closed: 0, urls: [], fail: null }); });

  const addAudit = async (fields = {}) => {
    const _id = newId();
    await HomepageAudit.collection.insertOne({ _id, url: 'https://site.test', snapshot: { url: 'https://site.test' }, ...fields });
    return String(_id);
  };
  const call = (method, id, end, key = quickAuditKey(id)) => api.request(method, `/api/homepage-audit-pdf/${id}/${end}`, { headers: key ? { 'X-Audit-Key': key } : {} });

  test('both routes need this audit\'s own key', async () => {
    const id = await addAudit();
    for (const key of [null, 'wrong', quickAuditKey(String(newId()))]) {
      assert.equal((await call('GET', id, 'data', key)).status, 403);
      assert.equal((await call('POST', id, 'generate', key)).status, 403);
    }
    assert.equal(chrome.launches, 0);
  });

  test('data: 200 with the mapped audit; unknown 404; bad id 400; no snapshot 422', async () => {
    const ok = await call('GET', await addAudit(), 'data');
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.success, true);
    assert.ok(body.data.sections);
    for (const [id, status, error] of [[String(newId()), 404, 'not_found'], ['bad-id', 400, 'invalid_id'], [await addAudit({ snapshot: null }), 422, 'malformed_snapshot']]) {
      const res = await call('GET', id, 'data');
      assert.deepEqual([res.status, (await res.json()).error], [status, error]);
    }
  });

  test('generate: makes the PDF once in <backend>/reports, then serves the saved file', async () => {
    const id = await addAudit();
    const file = path.join(REPORTS_DIR, `homepage-audit-${id}-${new Date().toISOString().split('T')[0]}.pdf`);
    made.push(file);
    for (let i = 0; i < 2; i += 1) {
      const res = await call('POST', id, 'generate');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.equal(res.headers.get('content-disposition'), `attachment; filename="${path.basename(file)}"`);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), chrome.pdf);
    }
    assert.deepEqual([chrome.launches, chrome.closed], [1, 1]);
    assert.deepEqual(fs.readFileSync(file), chrome.pdf);
    assert.deepEqual(chrome.urls, [`http://frontend.test/homepage-audit-report/${id}#key=${quickAuditKey(id)}`]);
    const saved = await HomepageAudit.findById(id).lean();
    assert.deepEqual([saved.pdf.status, saved.pdf.filePath], ['ready', file]);
  });

  test('generate: a failed render is a 500 and is saved as failed; an unknown audit is 404', async () => {
    const id = await addAudit();
    chrome.fail = 'page did not open';
    const res = await call('POST', id, 'generate');
    assert.deepEqual([res.status, (await res.json()).error], [500, 'generation_failed']);
    assert.equal(chrome.closed, 1);
    assert.equal((await HomepageAudit.findById(id).lean()).pdf.status, 'failed');
    assert.equal((await call('POST', String(newId()), 'generate')).status, 404);
  });
});
