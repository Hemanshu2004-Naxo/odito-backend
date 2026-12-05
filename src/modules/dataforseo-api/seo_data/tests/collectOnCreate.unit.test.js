import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { queueCollectionOnCreate } from '../../../app_user/controller/seoProjectController.js';

/** The project-create hook: best effort, after the response. Whatever the collection does, it resolves and never throws. */
describe('queueCollectionOnCreate', () => {
  const project = { _id: 'p1', main_url: 'https://example.com', toObject() { return { _id: 'p1', main_url: 'https://example.com' }; } };

  test('passes the plain project and the user to collectOnCreate', async () => {
    let seen = null;
    const out = await queueCollectionOnCreate(project, 'u1', { load: async () => ({ collectOnCreate: async (input) => { seen = input; return { accepted: true, scan: { id: 's1' } }; } }) });
    assert.equal(out.accepted, true);
    assert.deepEqual(seen, { project: { _id: 'p1', main_url: 'https://example.com' }, userId: 'u1' });
  });

  test('a failing collection (or a module that does not load) resolves as not accepted', async () => {
    const failed = await queueCollectionOnCreate(project, 'u1', { load: async () => ({ collectOnCreate: async () => { throw new Error('db down'); } }) });
    assert.deepEqual(failed, { accepted: false, reason: 'ERROR' });
    const unloaded = await queueCollectionOnCreate(project, 'u1', { load: async () => { throw new Error('import failed'); } });
    assert.deepEqual(unloaded, { accepted: false, reason: 'ERROR' });
  });

  test('returns before the collection runs (the response is never held up)', async () => {
    let ran = false;
    const pending = queueCollectionOnCreate(project, 'u1', { load: async () => ({ collectOnCreate: async () => { ran = true; return { accepted: false, reason: 'UP_TO_DATE' }; } }) });
    assert.equal(ran, false);
    await pending;
    assert.equal(ran, true);
  });
});
