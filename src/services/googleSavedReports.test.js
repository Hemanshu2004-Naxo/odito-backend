import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readReport, saveReports } from './googleSavedReports.js';

/** An in-memory stand-in for the GoogleSavedReport model (findOne / updateOne upsert). */
function memoryModel() {
  const docs = new Map();
  const key = (f) => JSON.stringify([String(f.project_id), f.service, f.resource_id, f.report, f.range]);
  return {
    docs,
    findOne: (f) => ({ lean: async () => docs.get(key(f)) ?? null }),
    updateOne: async (f, u) => { docs.set(key(f), { ...f, ...u.$set }); },
  };
}

const id = (report, range = '30') => ({ projectId: 'p1', service: 'analytics', resourceId: '123', report, range });

describe('saved Google reports', () => {
  test('a sync saves every report; one failing report keeps its previous copy and does not stop the others', async () => {
    const model = memoryModel();
    await saveReports([{ id: id('trends'), collect: async () => ({ v: 1 }) }], { model });
    const out = await saveReports([
      { id: id('trends'), collect: async () => { throw new Error('Google said 429'); } },
      { id: id('breakdowns'), collect: async () => ({ v: 2 }) },
    ], { model });
    assert.deepEqual(out, { saved: 1, failed: ['trends:30'] });
    assert.deepEqual((await readReport(id('trends'), { model })).payload, { v: 1 });
    assert.deepEqual((await readReport(id('breakdowns'), { model })).payload, { v: 2 });
  });

  test('reading never collects: nothing saved is null; another property or range is never mixed in', async () => {
    const model = memoryModel();
    await saveReports([{ id: id('trends', '7'), collect: async () => ({ v: 7 }) }], { model });
    assert.equal(await readReport(id('trends', '30'), { model }), null);
    assert.equal(await readReport({ ...id('trends', '7'), resourceId: '999' }, { model }), null);
    assert.deepEqual((await readReport(id('trends', '7'), { model })).payload, { v: 7 });
  });
});
