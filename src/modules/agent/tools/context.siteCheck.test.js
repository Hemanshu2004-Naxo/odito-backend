import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSite } from './context.js';

test('a recent site check is reused only when asked for, for the same site, for 5 minutes', async () => {
  let asked = 0; let t = 1_000;
  const ask = async () => { asked += 1; return { bridge: { installed: true, version: `1.${asked}.0` }, problem: null }; };
  const call = (reuse, siteUrl = 'https://a.example') => checkSite({ projectId: 'p-test', siteUrl, reuse, ask, now: () => t });
  assert.equal((await call(true)).bridge.version, '1.1.0');
  assert.equal((await call(true)).bridge.version, '1.1.0');
  assert.equal((await call(false)).bridge.version, '1.2.0'); // a change, or the settings page: asked live, and remembered
  assert.equal((await call(true)).bridge.version, '1.2.0');
  assert.equal((await call(true, 'https://b.example')).bridge.version, '1.3.0');
  t += 5 * 60_000;
  assert.equal((await call(true, 'https://b.example')).bridge.version, '1.4.0');
});
