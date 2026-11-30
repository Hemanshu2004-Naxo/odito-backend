/**
 * DEV-ONLY end-to-end smoke check for AI SEO agent changes, against YOUR dev backend and YOUR dev WordPress site
 * (with the Odito SEO Bridge installed). One meta description change: propose -> approve (+execute) -> read live ->
 * undo -> read live again. It changes the page's meta description for a few seconds and puts the original back.
 *
 * How it works (there is no "propose" API route: proposals are created by code only):
 *   1. propose  : in-process, through the real change service, into the dev database the dev API uses (MONGO_URI /
 *                 MONGO_DB_NAME from odito_backend/.env). The live value is read from WordPress through the Bridge.
 *   2. approve  : HTTP POST {api}/api/projects/{project}/agent/changes/{id}/approve as your test user (bearer token).
 *   3. read     : the page's live meta description, through the same Bridge reader.
 *   4. undo     : HTTP POST .../undo as the same user.
 *   5. read     : again; the result is PASS only if it equals the original.
 * Printed: HTTP status codes, change statuses, error codes and the before/after text. Never the token, credentials or
 * connection strings.
 *
 * Refuses to run when NODE_ENV is "production" or the API host contains "oditoai.com".
 *
 * Environment (names only):
 *   AGENT_SMOKE_API_BASE         dev API base URL, e.g. http://localhost:5000
 *   AGENT_SMOKE_TOKEN            bearer token of a TEST user who owns the project
 *   AGENT_SMOKE_PROJECT_ID       the project id (must have a WordPress connection with Bridge 1.5.0+)
 *   AGENT_SMOKE_PAGE_URL         a page URL on that WordPress site
 *   AGENT_SMOKE_DESCRIPTION      optional: the meta description to write (50-320 chars; default: a dated test text)
 *   plus odito_backend/.env: MONGO_URI, MONGO_DB_NAME, WORDPRESS_CREDENTIAL_ENCRYPTION_KEY
 *   and, only for a WordPress on localhost/a private address: WORDPRESS_ALLOW_PRIVATE_HOSTS=true
 *
 * Usage (from odito_backend/, with the dev backend running):  node scripts/agentChangeSmoke.js
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';

export const REQUIRED_ENV = Object.freeze(['AGENT_SMOKE_API_BASE', 'AGENT_SMOKE_TOKEN', 'AGENT_SMOKE_PROJECT_ID', 'AGENT_SMOKE_PAGE_URL']);

/**
 * Pure safety gate, run before anything else (no connection, no request).
 * @returns {{ ok: true, apiBase: URL } | { ok: false, reason: string }}
 */
export function checkSmokeSafety(env = process.env) {
  if (String(env.NODE_ENV || '').toLowerCase() === 'production') return { ok: false, reason: 'NODE_ENV is production. This script is for development only.' };
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) return { ok: false, reason: `Missing environment variables: ${missing.join(', ')}` };
  let apiBase;
  try { apiBase = new URL(env.AGENT_SMOKE_API_BASE); } catch { return { ok: false, reason: 'AGENT_SMOKE_API_BASE is not a valid URL.' }; }
  if (!['http:', 'https:'].includes(apiBase.protocol)) return { ok: false, reason: 'AGENT_SMOKE_API_BASE must be http(s).' };
  if (apiBase.hostname.toLowerCase().includes('oditoai.com')) return { ok: false, reason: 'AGENT_SMOKE_API_BASE points at oditoai.com (production). Refusing.' };
  if (!mongoose.isValidObjectId(env.AGENT_SMOKE_PROJECT_ID)) return { ok: false, reason: 'AGENT_SMOKE_PROJECT_ID is not a valid id.' };
  if (!/^https?:\/\//i.test(env.AGENT_SMOKE_PAGE_URL)) return { ok: false, reason: 'AGENT_SMOKE_PAGE_URL must be a full http(s) URL.' };
  return { ok: true, apiBase };
}

/** A dated test text inside the agent's meta description bounds (50-320). */
export function defaultSmokeDescription(now = new Date()) {
  return `Odito agent smoke test ${now.toISOString()}. This text is written and then undone automatically.`;
}

const show = (v) => (v == null ? '(empty)' : JSON.stringify(v));

async function api(apiBase, token, method, path) {
  const res = await fetch(new URL(path, apiBase), { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  let json = null; try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, json };
}

async function main() {
  dotenv.config();
  const gate = checkSmokeSafety(process.env);
  if (!gate.ok) { console.error(`REFUSED: ${gate.reason}`); process.exitCode = 2; return; }
  const { apiBase } = gate;
  const env = process.env;
  const projectId = env.AGENT_SMOKE_PROJECT_ID;
  const pageUrl = env.AGENT_SMOKE_PAGE_URL;
  const after = env.AGENT_SMOKE_DESCRIPTION || defaultSmokeDescription();
  console.log(`API: ${apiBase.origin}  project: ${projectId}  page: ${pageUrl}`);

  const [{ default: connectDB }, { getChangeService, defaultSiteContext }, { WRITERS }] = await Promise.all([
    import('../src/config/database.js'),
    import('../src/modules/agent/service/changeService.js'),
    import('../src/modules/agent/tools/writers/index.js'),
  ]);
  await connectDB(); // prints the database host and name only (credentials stripped)
  let pass = false;
  try {
    const service = getChangeService();
    const writer = WRITERS.meta_description;

    // 1. propose (in-process)
    const { change, created } = await service.propose({ projectId, tool: 'meta_description', target: { url: pageUrl }, after, proposedBy: { kind: 'system', model: null } });
    console.log(`\n1. PROPOSED  id=${change._id}  status=${change.status}  ${created ? 'new' : 'existing open proposal reused'}`);
    console.log(`   target:  ${change.target.type} ${change.target.id} (${change.target.url})  bridge ${change.bridgeVersion}`);
    console.log(`   before:  ${show(change.before)}`);
    console.log(`   after:   ${show(change.after)}`);

    // 2. approve (+ execute) over HTTP
    const approved = await api(apiBase, env.AGENT_SMOKE_TOKEN, 'POST', `/api/projects/${projectId}/agent/changes/${change._id}/approve`);
    const a = approved.json?.data;
    console.log(`\n2. APPROVE   HTTP ${approved.status}  status=${a?.status ?? '-'}  writeMode=${a?.writeMode ?? '-'}  verified=${a?.verification?.ok ?? '-'}${approved.json?.code ? `  code=${approved.json.code}` : ''}${a?.error?.code ? `  error=${a.error.code}` : ''}`);

    // 3. live value
    const site = await defaultSiteContext(projectId);
    const live1 = await writer.readLive(site, change.target);
    console.log(`\n3. LIVE      ${show(live1)}   ${live1 === change.after ? '(= after)' : '(!= after)'}`);

    // 4. undo over HTTP
    const undone = await api(apiBase, env.AGENT_SMOKE_TOKEN, 'POST', `/api/projects/${projectId}/agent/changes/${change._id}/undo`);
    const u = undone.json?.data;
    console.log(`\n4. UNDO      HTTP ${undone.status}  status=${u?.status ?? '-'}  restoredOk=${u?.rollback?.ok ?? '-'}${undone.json?.code ? `  code=${undone.json.code}` : ''}${u?.rollback?.error?.code ? `  error=${u.rollback.error.code}` : ''}`);

    // 5. live value again
    const live2 = await writer.readLive(site, change.target);
    pass = approved.status === 200 && a?.status === 'verified' && live1 === change.after
      && undone.status === 200 && u?.status === 'rolled_back' && live2 === change.before;
    console.log(`\n5. LIVE      ${show(live2)}   ${live2 === change.before ? '(= before: restored)' : '(!= before)'}`);
    console.log(`\nRESULT: ${pass ? 'PASS' : 'FAIL'}`);
  } catch (error) {
    console.error(`\nSTOPPED: ${error.code || error.name}: ${error.code ? error.message : 'see the error code'}`);
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
  process.exitCode = pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
