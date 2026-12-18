import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

import { deleteProjectCascade, purgeOrphanedSeoData, PAGE_DATA_COLLECTIONS } from './projectCascadeDeleteService.js';

/**
 * Deleting a project must never leave its page audit rows (seo_page_issues, seo_page_summary, ...) behind.
 * Real MongoDB on an isolated database (the guard refuses odito_dev).
 */
let db;
before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  db = mongoose.connection.db;
});
after(async () => { await mongoose.connection.close(); });

const oid = () => new mongoose.Types.ObjectId();
async function seedProject({ exists = true, trashed = false } = {}) {
  const _id = oid();
  if (exists) await db.collection('seoprojects').insertOne({ _id, user_id: oid(), project_name: 't', main_url: 'https://t.example', is_deleted: trashed });
  await db.collection('seo_page_issues').insertMany([{ projectId: _id, page_url: 'https://t.example/a', rule_id: 'faq_schema', status: 'open' }, { projectId: _id, page_url: 'https://t.example/b', rule_id: 'h1', status: 'open' }]);
  await db.collection('seo_page_summary').insertOne({ projectId: _id, page_url: 'https://t.example/a' });
  await db.collection('seo_page_data').insertOne({ projectId: _id, url: 'https://t.example/a' });
  return _id;
}
const left = async (id) => ({
  issues: await db.collection('seo_page_issues').countDocuments({ projectId: id }),
  summary: await db.collection('seo_page_summary').countDocuments({ projectId: id }),
  data: await db.collection('seo_page_data').countDocuments({ projectId: id }),
});

describe('project delete removes its page audit rows', () => {
  test('the registry covers seo_page_issues and seo_page_summary', () => {
    const names = PAGE_DATA_COLLECTIONS.map((c) => c.collection);
    assert.ok(names.includes('seo_page_issues') && names.includes('seo_page_summary'));
  });

  test('deleteProjectCascade removes issues + summary and only that project\'s', async () => {
    const victim = await seedProject({ trashed: true });
    const neighbour = await seedProject();
    const r = await deleteProjectCascade(String(victim));
    assert.equal(r.projectDeleted, true);
    assert.deepEqual(await left(victim), { issues: 0, summary: 0, data: 0 });
    assert.deepEqual(await left(neighbour), { issues: 2, summary: 1, data: 1 });
  });

  test('a failed page-data purge keeps the project (retryable) instead of orphaning rows', async () => {
    const victim = await seedProject({ trashed: true });
    const coll = db.collection('seo_page_issues');
    const proto = Object.getPrototypeOf(coll);
    const original = proto.deleteMany;
    proto.deleteMany = async function deleteMany(filter, ...rest) {
      if (this.collectionName === 'seo_page_issues') throw new Error('simulated write failure');
      return original.call(this, filter, ...rest);
    };
    let r;
    try { r = await deleteProjectCascade(String(victim)); } finally { proto.deleteMany = original; }
    assert.equal(r.retryable, true);
    assert.equal(r.projectDeleted, false);
    assert.equal(await db.collection('seoprojects').countDocuments({ _id: victim }), 1);
    // the retry finishes the job
    const again = await deleteProjectCascade(String(victim));
    assert.equal(again.projectDeleted, true);
    assert.deepEqual(await left(victim), { issues: 0, summary: 0, data: 0 });
  });

  test('purgeOrphanedSeoData removes rows of projects that no longer exist, never of trashed or live ones', async () => {
    const gone = await seedProject({ exists: false });
    const trashed = await seedProject({ trashed: true });
    const live = await seedProject();
    const r = await purgeOrphanedSeoData();
    assert.equal(r.failures.length, 0);
    assert.ok(r.collections.seo_page_issues.deleted >= 2);
    assert.deepEqual(await left(gone), { issues: 0, summary: 0, data: 0 });
    assert.deepEqual(await left(trashed), { issues: 2, summary: 1, data: 1 });
    assert.deepEqual(await left(live), { issues: 2, summary: 1, data: 1 });
    // idempotent
    const again = await purgeOrphanedSeoData();
    assert.equal(again.collections.seo_page_issues.deleted, 0);
  });
});
