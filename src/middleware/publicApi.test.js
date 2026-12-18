// Step 4 of the security hardening: deny by default. Walks EVERY /api route with the real routers, the same gate server.js mounts,
// and each final handler swapped for a stub (no database, no outbound calls). A request with no login must be stopped (401/403)
// unless the route is on PUBLIC_API; a public route must still get through. A new route that forgets its login check fails here.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';

const H = 'a'.repeat(64);
for (const [k, v] of Object.entries({ PORT: '1', CORS_ORIGIN: 'http://localhost:3000', MONGO_URI: 'mongodb://127.0.0.1:1/none', JWT_SECRET: H, BACKEND_URL: 'http://localhost:5000', PYTHON_WORKER_URL: 'http://127.0.0.1:1', VIDEO_WORKER_URL: 'http://127.0.0.1:1', WORKER_SHARED_SECRET: H, GOOGLE_TOKEN_ENCRYPTION_KEY: H, WORDPRESS_CREDENTIAL_ENCRYPTION_KEY: H, META_TOKEN_ENCRYPTION_KEY: H, WIX_CREDENTIAL_ENCRYPTION_KEY: H })) process.env[k] ||= v;

const { PUBLIC_API, isPublicApi, requireLoginUnlessPublic } = await import('./publicApi.js');
const { default: routes } = await import('../routes/index.js');
const { default: serpStandardRoutes } = await import('../modules/ranking/standard/serpStandardRoutes.js');

const REACHED = 299;
const stub = (req, res) => res.status(REACHED).end();
const ID = '6b2280000000000000000001';
const all = [];

const mountPath = (layer) => {
  if (layer.regexp?.fast_slash) return '';
  return (layer.regexp?.source || '').replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, ':p').replace(/\\\//g, '/').replace(/\\(.)/g, '$1');
};
function collect(stack, prefix) {
  for (const layer of stack) {
    if (layer.route) {
      layer.route.stack[layer.route.stack.length - 1].handle = stub;
      for (const method of Object.keys(layer.route.methods)) all.push([method.toUpperCase(), prefix + layer.route.path]);
    } else if (layer.handle?.stack) {
      const p = mountPath(layer);
      collect(layer.handle.stack, prefix + (p && p !== '/' ? (p.startsWith('/') ? p : `/${p}`) : ''));
    }
  }
}

let server; let base;
before(async () => {
  collect(serpStandardRoutes.stack, '/serp-standard');
  collect(routes.stack, '');
  const app = express();
  app.use(express.json());
  app.use('/api', requireLoginUnlessPublic);
  app.use('/api/serp-standard', serpStandardRoutes);
  app.use('/api', routes);
  app.use((err, req, res, next) => res.status(err.status || 500).end()); // eslint-disable-line no-unused-vars
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const send = (method, path, headers = {}) => new Promise((resolve) => {
  const req = http.request(`${base}/api${path}`, { method, agent: false, timeout: 5000, headers: { 'content-type': 'application/json', connection: 'close', ...headers } }, (res) => { res.resume(); resolve(res.statusCode); });
  req.on('timeout', () => { req.destroy(); resolve('timeout'); });
  req.on('error', () => resolve('error'));
  req.end(method === 'GET' ? undefined : '{}');
});
const urlFor = (path) => path.replace(/:[A-Za-z_]+(\([^)]*\))?\??/g, ID).replace(/\*/g, 'x');

test('the walk finds the routes (guards against a broken walk passing vacuously)', () => {
  assert.ok(all.length > 500, `only ${all.length} routes found`);
});

test('without a login, every route not on the public list is refused', async () => {
  const leaks = [];
  const seen = new Set();
  for (const [method, path] of all) {
    const key = `${method} ${path}`;
    if (seen.has(key) || isPublicApi(method, urlFor(path))) continue;
    seen.add(key);
    let status = await send(method, urlFor(path));
    for (let i = 0; i < 3 && typeof status !== 'number'; i++) status = await send(method, urlFor(path));
    if (status !== 401 && status !== 403) leaks.push(`${key} -> ${status}`);
  }
  assert.deepEqual(leaks, []);
});

test('every public entry names a route that exists and still answers without a login', async () => {
  const missing = PUBLIC_API.filter(([m, p]) => !all.some(([rm, rp]) => rm === m && urlFor(rp) === urlFor(p)));
  assert.deepEqual(missing, []);
  for (const [method, path, why] of PUBLIC_API) {
    const res = await fetch(`${base}/api${urlFor(path)}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    const body = await res.text();
    // The plugin routes answer 401 from their OWN check (plugin id + secret), never from the login gate.
    if (/pluginAuth/.test(why)) assert.match(body, /UNAUTHORIZED_PLUGIN/, `${method} ${path}`);
    else assert.notEqual(res.status, 401, `${method} ${path} should not need a login`);
  }
});

test('a wrong worker secret is refused, not treated as a visitor', async () => {
  assert.equal(await send('GET', '/app_user/projects', { 'x-worker-secret': 'wrong' }), 401);
  assert.equal(await send('POST', '/jobs/claim', { 'x-worker-secret': 'wrong' }), 401);
  assert.equal(await send('POST', '/jobs/claim'), 401);
});

test('the removed email-only onboarding address is gone', async () => {
  assert.equal(all.some(([, p]) => /\/onboard$/.test(p)), false);
});

test('matching is exact: a public path does not open its neighbours', () => {
  assert.equal(isPublicApi('POST', '/homepage-audit'), true);
  assert.equal(isPublicApi('GET', '/homepage-audit'), false);
  assert.equal(isPublicApi('POST', '/homepage-audit/x/y'), false);
  assert.equal(isPublicApi('POST', '/plans'), false);
  assert.equal(isPublicApi('HEAD', '/plans'), true);
  assert.equal(isPublicApi('POST', '/auth/loginx'), false);
});
