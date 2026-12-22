// Step 3 of the security hardening: private files and Quick Audits. Real HTTP against the same mounts and routers server.js uses, with a
// temporary folder instead of the real files and no database: the guards must answer before any handler looks anything up.
import test, { before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.JWT_SECRET ||= 'test-only-secret-for-private-files';
for (const [k, v] of Object.entries({ BACKEND_URL: 'http://localhost:5000', CORS_ORIGIN: 'http://localhost:3000', PYTHON_WORKER_URL: 'http://localhost:8000', VIDEO_WORKER_URL: 'http://localhost:8001', MONGO_URI: 'mongodb://127.0.0.1:1/none' })) process.env[k] ||= v;

const { mountPublicStorage, mountSignedVideos } = await import('./fileRoutes.js');
const { signVideoUrl, videoLinks, quickAuditKey, isValidVideoLink, VIDEO_SHARE_TTL_S } = await import('../utils/signedAccess.js');
const { default: HomepageAudit } = await import('../modules/external/model/HomepageAudit.js');
const { default: externalRoutes } = await import('../modules/external/routes/externalRoutes.js');
const { default: pdfRoutes } = await import('../modules/homepageAuditPdf/routes/homepageAuditPdfRoutes.js');
const { default: HomepageAuditVideoService } = await import('../modules/external/service/homepageAuditVideo.service.js');
const { default: externalServiceModule } = await import('../modules/external/service/externalService.js');

const ID = 'a'.repeat(24);
const FILE = `${ID}-${'b'.repeat(24)}.mp4`;
let root, server, base, stored;

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'odito-files-'));
  const put = (rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  for (const f of ['avatars/a.webp', `social_media/${ID}/p.jpg`, `business_profile_posts/${ID}/g.jpg`, 'plugin/p.zip', 'screenshots/s.png', 'loose.txt']) put(`storage/${f}`, 'file');
  put(`public/videos/${FILE}`, '0123456789');
  put('public/videos/notes.txt', 'private');
  put(`reports/report-${ID}-2026-12-16.pdf`, 'pdf');
  const app = express();
  mountPublicStorage(app, path.join(root, 'storage'));
  mountSignedVideos(app, path.join(root, 'public/videos'));
  app.use(express.json());
  app.use('/api/external', externalRoutes);
  app.use('/api', externalRoutes);
  app.use('/api/homepage-audit-pdf', pdfRoutes);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  stored = `${base}/videos/${FILE}`;
});
after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
const status = async (url, init) => (await fetch(url.startsWith('http') ? url : base + url, init)).status;

test('post images and avatars stay open; every other stored file has no address', async () => {
  for (const p of ['avatars/a.webp', `social_media/${ID}/p.jpg`, `business_profile_posts/${ID}/g.jpg`]) assert.equal(await status(`/storage/${p}`), 200, p);
  for (const p of ['/storage/plugin/p.zip', '/storage/screenshots/s.png', '/storage/loose.txt', '/storage/avatars/%2e%2e/plugin/p.zip', '/storage/avatars/..%2fplugin%2fp.zip', '/storage/avatars/..%5cplugin%5cp.zip', `/reports/report-${ID}-2026-12-16.pdf`, '/audio/x.mp3']) {
    assert.ok([403, 404].includes(await status(p)), p);
  }
});

test('a video opens only with its own signed link, and supports seeking', async () => {
  assert.equal(await status(stored), 403);
  const good = signVideoUrl(stored);
  assert.equal(await status(good), 200);
  const part = await fetch(good, { headers: { Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '234');
  const u = new URL(good);
  u.searchParams.set('exp', String(Number(u.searchParams.get('exp')) + 999999));
  assert.equal(await status(u.toString()), 403, 'a visitor cannot extend the expiry');
  const other = good.replace(FILE, FILE.replace('b', 'c'));
  assert.equal(await status(other), 403, 'a signature is for one file');
  assert.equal(await status(`${good}&sig=x`), 403, 'a repeated parameter is refused');
  assert.equal(await status(`/videos/notes.txt${new URL(good).search}`), 403);
});

test('over HTTP: a signed link is served as video/mp4, an expired one is refused, and one whose file is missing is 404', async () => {
  const res = await fetch(signVideoUrl(stored));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^video\/mp4/);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(await status(signVideoUrl(stored, 3600, Date.now() - 2 * 3600e3)), 403);
  assert.equal(await status(signVideoUrl(stored.replace(FILE, FILE.replace('b', 'c')))), 404, 'rendered into another folder');
});

test('links expire: about an hour to watch, 7 days when copied', () => {
  const now = Date.now();
  const check = (url, at) => { const u = new URL(url); return isValidVideoLink(FILE, u.searchParams.get('exp'), u.searchParams.get('sig'), at); };
  const view = signVideoUrl(stored, undefined, now);
  assert.equal(check(view, now + 59 * 60e3), true);
  assert.equal(check(view, now + 66 * 60e3), false);
  const share = signVideoUrl(stored, VIDEO_SHARE_TTL_S, now);
  assert.equal(check(share, now + 6.9 * 864e5), true);
  assert.equal(check(share, now + 7.1 * 864e5), false);
  assert.deepEqual(videoLinks(null), { videoUrl: null, shareUrl: null });
});

test('every Quick Audit route refuses an audit id without its own key, before touching the database', async () => {
  const find = mock.method(HomepageAudit, 'findById', () => { throw new Error('database reached'); });
  const update = mock.method(HomepageAudit, 'findByIdAndUpdate', () => { throw new Error('database reached'); });
  const json = { 'Content-Type': 'application/json' };
  const calls = [
    [`/api/homepage-audit/${ID}`, { method: 'PATCH', headers: json, body: JSON.stringify({ type: 'performance', performance_score: 1 }) }],
    [`/api/external/homepage-audit/${ID}`, { method: 'PATCH', headers: json, body: JSON.stringify({ type: 'performance', performance_score: 1 }) }],
    ['/api/external/homepage-audit-video', { method: 'POST', headers: json, body: JSON.stringify({ auditId: ID }) }],
    [`/api/external/homepage-audit-video/${ID}`, { headers: {} }],
    [`/api/homepage-audit-video/${ID}`, { headers: {} }],
    [`/api/homepage-audit-pdf/${ID}/data`, { headers: {} }],
    [`/api/homepage-audit-pdf/${ID}/generate`, { method: 'POST', headers: {} }],
  ];
  for (const [url, init] of calls) {
    assert.equal(await status(url, init), 403, `${url} without a key`);
    assert.equal(await status(url, { ...init, headers: { ...init.headers, 'X-Audit-Key': quickAuditKey('c'.repeat(24)) } }), 403, `${url} with another audit's key`);
  }
  assert.equal(find.mock.callCount() + update.mock.callCount(), 0);
  mock.restoreAll();
});

test("with its own key the visitor's audit opens, and its video comes back as signed links", async () => {
  mock.method(HomepageAudit, 'findById', () => ({ select: () => ({ lean: async () => ({ video: { status: 'RENDERED', videoUrl: stored } }) }) }));
  const res = await fetch(`${base}/api/external/homepage-audit-video/${ID}`, { headers: { 'X-Audit-Key': quickAuditKey(ID) } });
  assert.equal(res.status, 200);
  const { data } = await res.json();
  assert.equal(await status(data.videoUrl), 200);
  assert.equal(await status(data.shareUrl), 200);
  assert.deepEqual(await HomepageAuditVideoService.getStatus(ID).then((d) => d.status), 'RENDERED');
  mock.restoreAll();
});

test('two visitors checking the same website each get their own audit and key', async () => {
  let n = 0;
  mock.method(HomepageAudit, 'create', async () => ({ _id: { toString: () => String(++n).padStart(24, '0') } }));
  const service = typeof externalServiceModule === 'function' ? new externalServiceModule() : externalServiceModule;
  service.setCache('https://example.com', { normalizedUrl: 'example.com', result: { success: true, data: { score: 70 } } });
  const a = await service.runHomepageAudit('https://example.com');
  const b = await service.runHomepageAudit('https://example.com');
  assert.notEqual(a.data._audit_id, b.data._audit_id);
  assert.equal(a.data._audit_key, quickAuditKey(a.data._audit_id));
  assert.notEqual(a.data._audit_key, b.data._audit_key);
  assert.equal(service.getFromCache('https://example.com').result.data._audit_key, undefined, 'the shared copy never holds a key');
  mock.restoreAll();
});

test('server.js mounts no folder by itself', () => {
  const src = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
  assert.equal(/express\.static/.test(src), false);
  assert.match(src, /mountPublicStorage\(app, storagePath\)/);
  assert.match(src, /mountSignedVideos\(app, videosDir\)/);
});
