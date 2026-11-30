/**
 * DEV-ONLY checks of the Odito SEO Bridge 1.7.0 on YOUR dev WordPress site (Phase 4 Step 9a). Records every value it
 * changes on WP_DEV_TEST_POST_ID and restores it at the end (also after a failure).
 *
 *   1. GET /status reports version 1.7.0
 *   2. PUT /seo/{id} title WITHOUT `expected` writes (read back equals the test value)
 *   3. PUT /seo/{id} title WITH a wrong `expected` returns CONFLICT and changes nothing
 *   4. DELETE /faq-schema/{id} is refused for WP_DEV_LOW_USER and allowed for the admin user
 *   5. the original title and FAQ schema are back
 *
 * Prints PASS/FAIL per check and the values' lengths, never credentials. Refuses NODE_ENV=production and any URL on
 * oditoai.com.
 *
 * Environment (names only; load D:\Projects\Odito\devchecks.env with --env-file, never copy it into the repo):
 *   WP_DEV_URL, WP_DEV_ADMIN_USER, WP_DEV_ADMIN_APP_PASSWORD, WP_DEV_LOW_USER, WP_DEV_LOW_APP_PASSWORD, WP_DEV_TEST_POST_ID
 *   and, for a WordPress on localhost / a private address: WORDPRESS_ALLOW_PRIVATE_HOSTS=true
 *
 * Usage (from odito_backend/):  node --env-file=../devchecks.env scripts/bridge170DevChecks.js
 */
import { pathToFileURL } from 'node:url';

export const REQUIRED_ENV = Object.freeze(['WP_DEV_URL', 'WP_DEV_ADMIN_USER', 'WP_DEV_ADMIN_APP_PASSWORD', 'WP_DEV_LOW_USER', 'WP_DEV_LOW_APP_PASSWORD', 'WP_DEV_TEST_POST_ID']);

/** Pure safety gate. @returns {{ok: true, siteUrl: string, postId: number} | {ok: false, reason: string}} */
export function checkBridgeDevSafety(env = process.env) {
  if (String(env.NODE_ENV || '').toLowerCase() === 'production') return { ok: false, reason: 'NODE_ENV is production. This script is for development only.' };
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) return { ok: false, reason: `Missing environment variables: ${missing.join(', ')}` };
  let url;
  try { url = new URL(env.WP_DEV_URL); } catch { return { ok: false, reason: 'WP_DEV_URL is not a valid URL.' }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { ok: false, reason: 'WP_DEV_URL must be http(s).' };
  if (/oditoai\.com/i.test(url.hostname)) return { ok: false, reason: 'WP_DEV_URL is on oditoai.com. Refusing.' };
  const postId = Number(env.WP_DEV_TEST_POST_ID);
  if (!Number.isInteger(postId) || postId < 1) return { ok: false, reason: 'WP_DEV_TEST_POST_ID must be a positive integer.' };
  return { ok: true, siteUrl: url.origin + url.pathname.replace(/\/+$/, ''), postId };
}

async function main() {
  const gate = checkBridgeDevSafety(process.env);
  if (!gate.ok) { console.error(`REFUSED: ${gate.reason}`); process.exitCode = 2; return; }
  const { siteUrl, postId } = gate;
  const env = process.env;
  const [{ default: bridge }, { buildFaqPageJsonLd }] = await Promise.all([
    import('../src/modules/external_integration/service/oditoSeoBridgeService.js'),
    import('../src/modules/tasks/service/faqSchema.js'),
  ]);
  const admin = { site_url: siteUrl, username: env.WP_DEV_ADMIN_USER, application_password: env.WP_DEV_ADMIN_APP_PASSWORD };
  const low = { site_url: siteUrl, username: env.WP_DEV_LOW_USER, application_password: env.WP_DEV_LOW_APP_PASSWORD };
  const results = [];
  const check = (name, pass, note = '') => { results.push({ name, pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note ? `  (${note})` : ''}`); };
  const len = (v) => (v == null ? 'empty' : `${String(v).length} chars`);

  let originalTitle; let originalFaq; let titleChanged = false; let faqChanged = false;
  try {
    const status = await bridge.getBridgeStatus(admin);
    check('1. /status version is 1.7.0', status.installed && status.bridgeVersion === '1.7.0', `installed=${status.installed} version=${status.bridgeVersion}`);

    originalTitle = (await bridge.readSeoData(admin, postId)).fields?.title ?? null;
    originalFaq = (await bridge.readFaqSchema(admin, postId)).pairs;
    console.log(`recorded: title ${len(originalTitle)}, FAQ ${originalFaq ? `${originalFaq.length} pairs` : 'none'}`);

    const marker = `Odito Bridge check ${new Date().toISOString()}`;
    titleChanged = true;
    await bridge.writeSeoField(admin, postId, 'title', marker);
    check('2. PUT /seo without expected writes', (await bridge.readSeoData(admin, postId)).fields?.title === marker);

    let conflict = null;
    try { await bridge.writeSeoField(admin, postId, 'title', `${marker} (must not land)`, { expected: 'definitely not the current title' }); } catch (e) { conflict = e?.code; }
    const afterConflict = (await bridge.readSeoData(admin, postId)).fields?.title;
    check('3. PUT /seo with a wrong expected is CONFLICT and changes nothing', conflict === 'CONFLICT' && afterConflict === marker, `code=${conflict}`);

    // FAQ delete needs an FAQ to delete: add a test one when the post has none.
    if (!originalFaq) {
      faqChanged = true;
      await bridge.writeFaqSchema(admin, postId, buildFaqPageJsonLd([{ question: 'Odito Bridge check?', answer: 'This test FAQ is removed again.' }]));
    }
    let lowRefused = false;
    try { await bridge.deleteFaqSchema(low, postId); } catch { lowRefused = true; }
    const stillThere = !!(await bridge.readFaqSchema(admin, postId)).pairs;
    check('4a. FAQ delete refused for the low-privilege user', lowRefused && stillThere);
    faqChanged = true;
    await bridge.deleteFaqSchema(admin, postId);
    check('4b. FAQ delete allowed for the admin user', !(await bridge.readFaqSchema(admin, postId)).pairs);
  } catch (error) {
    check('unexpected error', false, `${error?.code || error?.name || 'error'}`);
  } finally {
    try {
      if (titleChanged) await bridge.writeSeoField(admin, postId, 'title', originalTitle ?? '');
      if (faqChanged && originalFaq) await bridge.writeFaqSchema(admin, postId, buildFaqPageJsonLd(originalFaq));
      if (faqChanged && !originalFaq && (await bridge.readFaqSchema(admin, postId)).pairs) await bridge.deleteFaqSchema(admin, postId);
      const t = (await bridge.readSeoData(admin, postId)).fields?.title ?? null;
      const f = (await bridge.readFaqSchema(admin, postId)).pairs;
      check('5. original title and FAQ restored', (t ?? null) === (originalTitle ?? null) && JSON.stringify(f ?? null) === JSON.stringify(originalFaq ?? null));
    } catch (e) { check('5. restore', false, `${e?.code || 'error'}: restore by hand`); }
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(failed ? `RESULT: FAIL (${failed} of ${results.length})` : `RESULT: PASS (${results.length} checks)`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
