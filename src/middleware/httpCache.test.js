import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { apiPrivateByDefault, staticFileOptions } from './httpCache.js';
import subscriptionRoutes from '../modules/subscription/routes/subscriptionRoutes.js';

// The same wiring as server.js: static files with staticFileOptions, then apiPrivateByDefault before the /api routes.
let server; let base; let dir;
// A conditional GET as a browser sends it. (fetch() is not used here: for a hand-set If-None-Match it also sends
// `Cache-Control: no-cache`, which makes Express answer 200 by design.)
const conditionalGet = (url, etag) => new Promise((resolve, reject) => {
  http.get(url, { headers: { 'If-None-Match': etag } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odito-httpcache-'));
  fs.writeFileSync(path.join(dir, 'shot.png'), 'png');
  const app = express();
  app.use('/storage', express.static(dir, staticFileOptions));
  app.use('/api', apiPrivateByDefault);
  app.get('/api/own-header', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true }); });
  app.use('/api', subscriptionRoutes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GET /api/plans: public 5 min with an ETag, a revalidation is a 304', async () => {
  const res = await fetch(`${base}/api/plans`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  const etag = res.headers.get('etag');
  assert.ok(etag);
  assert.equal(await conditionalGet(`${base}/api/plans`, etag), 304);
});

test('authenticated /api responses are never public: private, no-cache (even the 401)', async () => {
  const res = await fetch(`${base}/api/subscription`);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('cache-control'), 'private, no-cache');
  const withBadToken = await fetch(`${base}/api/subscription`, { headers: { Authorization: 'Bearer nope' } });
  assert.equal(withBadToken.headers.get('cache-control'), 'private, no-cache');
});

test('a handler that sets its own Cache-Control keeps it', async () => {
  const res = await fetch(`${base}/api/own-header`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('/storage files: private, no-cache with ETag + Last-Modified (not express.static\'s public default)', async () => {
  const res = await fetch(`${base}/storage/shot.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'private, no-cache');
  assert.ok(res.headers.get('etag'));
  assert.ok(res.headers.get('last-modified'));
  assert.equal(await conditionalGet(`${base}/storage/shot.png`, res.headers.get('etag')), 304);
});
