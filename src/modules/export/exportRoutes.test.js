import '../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, fakePuppeteer, blockedConnections, newId } from '../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Real routes, login, project access and PDF service. Only Chrome is fake.
const REPORTS_DIR = path.resolve(import.meta.dirname, '../../../reports'); // must stay <backend>/reports when files move
const today = () => new Date().toISOString().split('T')[0];

describe('project PDF export: /api/export', () => {
  let ids; let project; let api; let chrome; let generateRealPDF;
  const made = [];
  const reportFile = (id) => { const f = path.join(REPORTS_DIR, `report-${id}-${today()}.pdf`); made.push(f); return f; };

  before(async () => {
    chrome = await fakePuppeteer();
    ids = await openDatabase({ owner: {}, other: {} });
    project = await addProject(ids.owner);
    ({ generateRealPDF } = await import('../pdf/service/pdfGeneratorService.js'));
    api = await startServer({ '/api/export': (await import('../pdf/routes/exportRoutes.js')).default });
  });
  after(async () => {
    await api?.close();
    await closeDatabase();
    for (const f of made) fs.rmSync(f, { force: true });
    assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
  });
  beforeEach(() => { Object.assign(chrome, { launches: 0, closed: 0, urls: [], fail: null }); });

  const url = (id) => `/api/export/projects/${id}/export/seo`;

  for (const method of ['GET', 'POST']) {
    test(`${method}: signed out is 401, another user is 403, an unknown project is 404; Chrome never starts`, async () => {
      assert.equal((await api.request(method, url(project))).status, 401);
      assert.equal((await api.request(method, url(project), { as: ids.other })).status, 403);
      assert.equal((await api.request(method, url(newId()), { as: ids.owner })).status, 404);
      assert.equal(chrome.launches, 0);
    });

    test(`${method}: the owner gets the PDF, saved in <backend>/reports`, async () => {
      const file = reportFile(project);
      fs.rmSync(file, { force: true });
      const res = await api.request(method, url(project), { as: ids.owner });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.equal(res.headers.get('content-disposition'), `attachment; filename="${path.basename(file)}"`);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), chrome.pdf);
      assert.deepEqual(fs.readFileSync(file), chrome.pdf);
      assert.deepEqual(chrome.urls, [`http://frontend.test/project/${project}/report?export=true&type=seo`]);
      assert.deepEqual([chrome.launches, chrome.closed], [1, 1]);
    });
  }

  test('a failed render is a 500 in JSON, and Chrome is closed', async () => {
    chrome.fail = 'page did not open';
    const res = await api.request('POST', url(project), { as: ids.owner });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { success: false, message: 'Failed to generate PDF', error: 'page did not open' });
    assert.equal(chrome.closed, 1);
  });

  test('GET /status answers', async () => {
    const res = await api.request('GET', '/api/export/status');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).success, true);
  });

  test('the audit email job uses the same service: finds the project owner and returns the file name', async () => {
    const file = reportFile(project);
    assert.equal(await generateRealPDF(String(project)), path.basename(file));
    assert.equal(chrome.launches, 1);
    await assert.rejects(generateRealPDF(String(newId())), /no user found/);
    assert.equal(chrome.launches, 1);
  });
});
