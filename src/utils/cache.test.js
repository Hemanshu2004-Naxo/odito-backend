import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache, isEmptyValue, keys, toPlain } from './cache.js';

const clock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; };
const deferred = () => { let resolve; let reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
const quiet = { warn() {} };

test('miss then hit: fetch runs once, value returned on both', async () => {
  const c = createCache();
  let calls = 0;
  const fetch = async () => { calls += 1; return { a: 1 }; };
  assert.deepEqual(await c.getOrSet('v1:t:global:x', 60, fetch), { a: 1 });
  assert.deepEqual(await c.getOrSet('v1:t:global:x', 60, fetch), { a: 1 });
  assert.equal(calls, 1);
  assert.equal(c.stats().hits, 1);
});

test('TTL: entry expires after ttlSeconds', async () => {
  const k = clock(); const c = createCache({ now: k.now });
  let n = 0; const fetch = async () => ++n;
  await c.getOrSet('v1:t:global:x', 10, fetch);
  k.advance(9_999); assert.equal(await c.getOrSet('v1:t:global:x', 10, fetch), 1);
  k.advance(2); assert.equal(await c.getOrSet('v1:t:global:x', 10, fetch), 2);
});

test('empty results are kept only emptyTtlSeconds (default 30 s), custom isEmpty respected', async () => {
  const k = clock(); const c = createCache({ now: k.now });
  let n = 0;
  await c.getOrSet('v1:t:global:e', 600, async () => { n += 1; return null; });
  k.advance(29_000); await c.getOrSet('v1:t:global:e', 600, async () => { n += 1; return null; });
  assert.equal(n, 1);
  k.advance(2_000); await c.getOrSet('v1:t:global:e', 600, async () => { n += 1; return null; });
  assert.equal(n, 2);
  let m = 0; const lists = async () => { m += 1; return { a: [], b: [] }; };
  await c.getOrSet('v1:t:global:l', 600, lists, { isEmpty: (v) => !v.a.length && !v.b.length });
  k.advance(31_000); await c.getOrSet('v1:t:global:l', 600, lists, { isEmpty: (v) => !v.a.length && !v.b.length });
  assert.equal(m, 2);
});

test('stampede: 50 concurrent misses share one fetch', async () => {
  const c = createCache(); const d = deferred(); let calls = 0;
  const all = Array.from({ length: 50 }, () => c.getOrSet('v1:t:global:s', 60, () => { calls += 1; return d.promise; }));
  d.resolve(['v']);
  const out = await Promise.all(all);
  assert.equal(calls, 1);
  assert.ok(out.every((v) => v[0] === 'v'));
  assert.equal(c.stats().shared, 49);
});

test('invalidation while a fetch is in flight: the old fetch is not stored and new callers do not join it', async () => {
  const c = createCache(); const old = deferred();
  const first = c.getOrSet('v1:t:global:r', 60, () => old.promise);
  c.del('v1:t:global:r');
  const second = c.getOrSet('v1:t:global:r', 60, async () => 'fresh');
  old.resolve('stale');
  assert.equal(await first, 'stale'); // the caller that started before the write gets what it read
  assert.equal(await second, 'fresh');
  assert.equal(await c.getOrSet('v1:t:global:r', 60, async () => 'never'), 'fresh');
});

test('delPrefix during an in-flight fetch also drops its result', async () => {
  const c = createCache(); const old = deferred();
  const p = c.getOrSet('v1:area:global:a', 60, () => old.promise);
  c.delPrefix('v1:area:');
  old.resolve('stale'); await p;
  assert.equal(await c.getOrSet('v1:area:global:a', 60, async () => 'fresh'), 'fresh');
});

test('del / delPrefix remove stored keys and leave others', async () => {
  const c = createCache();
  await c.getOrSet('v1:a:global:1', 60, async () => 1);
  await c.getOrSet('v1:a:global:2', 60, async () => 2);
  await c.getOrSet('v1:b:global:1', 60, async () => 3);
  c.del('v1:a:global:1'); assert.equal(c.size, 2);
  c.delPrefix('v1:a:'); assert.equal(c.size, 1);
  assert.equal(await c.getOrSet('v1:b:global:1', 60, async () => 99), 3);
});

test('a failing fetch is not cached and its error propagates', async () => {
  const c = createCache(); let n = 0;
  await assert.rejects(c.getOrSet('v1:t:global:f', 60, async () => { n += 1; throw new Error('db down'); }), /db down/);
  assert.equal(await c.getOrSet('v1:t:global:f', 60, async () => { n += 1; return 'ok'; }), 'ok');
  assert.equal(n, 2);
});

test('cache failure falls back to the fetch (never crashes the read)', async () => {
  const broken = createCache({ clone: () => { throw new Error('cache broken'); }, logger: quiet });
  assert.equal(await broken.getOrSet('v1:t:global:b', 60, async () => 'from db'), 'from db');
  assert.ok(broken.stats().errors >= 1);
});

test('callers cannot mutate the cached value', async () => {
  const c = createCache();
  const a = await c.getOrSet('v1:t:global:m', 60, async () => ({ list: [1] }));
  a.list.push(2);
  const b = await c.getOrSet('v1:t:global:m', 60, async () => ({ list: [] }));
  assert.deepEqual(b, { list: [1] });
});

test('LRU: oldest entry is evicted past maxEntries, a recent read keeps an entry', async () => {
  const c = createCache({ maxEntries: 2 });
  await c.getOrSet('v1:t:global:1', 60, async () => 1);
  await c.getOrSet('v1:t:global:2', 60, async () => 2);
  await c.getOrSet('v1:t:global:1', 60, async () => 'x'); // touch 1
  await c.getOrSet('v1:t:global:3', 60, async () => 3);   // evicts 2
  assert.equal(await c.getOrSet('v1:t:global:1', 60, async () => 'refetched'), 1);
  assert.equal(await c.getOrSet('v1:t:global:2', 60, async () => 'refetched'), 'refetched');
});

test('keys: versioned, per-project keys need the project id, ":" cannot collide', () => {
  assert.equal(keys.global('plans'), 'v1:plans:global');
  assert.equal(keys.project('weekly-settings', 'abc'), 'v1:weekly-settings:project:abc');
  assert.notEqual(keys.project('s', 'p1'), keys.project('s', 'p2'));
  assert.throws(() => keys.project('s', undefined), /needs a project id/);
  assert.throws(() => keys.project('s', ''), /needs a project id/);
  assert.notEqual(keys.global('t', 'a:b', 'c'), keys.global('t', 'a', 'b:c'));
});

test('getOrSet refuses unversioned keys and missing TTLs', async () => {
  const c = createCache();
  await assert.rejects(c.getOrSet('settings', 60, async () => 1), /versioned/);
  await assert.rejects(c.getOrSet('v1:x', 0, async () => 1), /ttlSeconds/);
  await assert.rejects(c.getOrSet('v1:x', undefined, async () => 1), /ttlSeconds/);
});

test('isEmptyValue / toPlain', () => {
  for (const v of [null, undefined, [], {}]) assert.equal(isEmptyValue(v), true);
  for (const v of [0, '', false, [0], { a: 1 }, new Date()]) assert.equal(isEmptyValue(v), false);
  assert.deepEqual(toPlain({ d: new Date(0), u: undefined }), { d: '1970-01-01T00:00:00.000Z' });
});
