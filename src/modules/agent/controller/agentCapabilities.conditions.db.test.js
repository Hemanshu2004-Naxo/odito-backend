import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { getCapabilitiesHandler } from './agentSettingsController.js';

// GET /agent/capabilities: the registry + this project's site conditions from its open audit rows (who prints the entity).
const DB_NAME = `odito_test_agentcaps_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try { await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 }); up = true; } catch { /* skipped */ }
});
after(async () => {
  // Models registered by the controller's imports build their indexes in the background: wait, or they re-create the DB.
  if (up) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});

const call = async (projectId) => {
  let body;
  await getCapabilitiesHandler({ project: { _id: projectId } }, { json: (b) => { body = b; return b; } });
  return body.data.capabilities.find((c) => c.key === 'organization_schema');
};
const row = (projectId, organization) => ({ projectId, issue_code: 'organization_schema', status: 'open', page_url: 'https://naxonify.com/', context: organization ? { organization } : {} });

test('theme / snippet entity -> not fixable, with the reason and manual steps; Rank Math entity missing the address -> needs details', async (t) => {
  if (!up) return t.skip('no local MongoDB');
  const coll = mongoose.connection.db.collection('seo_page_issues');
  const theme = new mongoose.Types.ObjectId(); const rm = new mongoose.Types.ObjectId(); const legacy = new mongoose.Types.ObjectId();
  await coll.insertMany([
    row(theme, { status: 'incomplete', source: 'other', entity_id: 'https://naxonify.com/#brand', types: ['ProfessionalService'], seo_plugin_person: 'rank_math', missing: ['address'] }),
    row(rm, { status: 'incomplete', source: 'rank_math', missing: ['address'] }),
    row(legacy, null),
  ]);
  const a = await call(theme);
  assert.equal(a.site.fixable, false);
  assert.match(a.site.reason, /printed by your theme or a code snippet/);
  assert.match(a.site.manual.join(' '), /ProfessionalService \(https:\/\/naxonify\.com\/#brand\)/);
  const b = await call(rm);
  assert.deepEqual({ fixable: b.site.fixable, needsInput: b.site.needsInput }, { fixable: true, needsInput: true });
  const shared = new mongoose.Types.ObjectId();
  await coll.insertOne({ ...row(shared, { status: 'incomplete', source: 'other', entity_id: 'https://naxonify.com/#organization', types: ['Organization'], missing: ['address'] }), page_url: 'https://naxonify.com/team' });
  const d = await call(shared);
  assert.deepEqual({ fixable: d.site.fixable, needsInput: d.site.needsInput }, { fixable: true, needsInput: true }, 'a snippet copy under Rank Math\'s own @id is completed through Rank Math');
  const c = await call(legacy);
  assert.equal(c.site, undefined, 'audited before sources were recorded: no condition, the agent checks the live site');
});
