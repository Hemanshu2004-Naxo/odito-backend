import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { generateAfterAudit, autoOnAuditEnabled } from '../service/auditTrigger.js';
import WeeklyPlan from '../model/WeeklyPlan.js';

// The weekly plan is made automatically when a project's audit finishes (no "Generate now" click needed).
const PID = new mongoose.Types.ObjectId().toString();
const quiet = { info: () => {}, warn: () => {} };
const on = { enabled: true };
const fakeGen = (impl) => { const calls = []; return { calls, generatePlan: async (a) => { calls.push(a); return impl(a); } }; };

describe('generateAfterAudit', () => {
  test('creates this week\'s plan with trigger "audit" and no user', async () => {
    const g = fakeGen(() => ({ created: true, plan: { _id: 'p1' }, tasks: [1, 2, 3] }));
    const r = await generateAfterAudit(PID, { generator: g, config: on, env: {}, log: quiet });
    assert.deepEqual(r, { status: 'created', planId: 'p1' });
    assert.deepEqual(g.calls, [{ projectId: PID, trigger: 'audit', userId: null }]);
  });
  test('a week that already has a plan is left alone', async () => {
    const g = fakeGen(() => ({ created: false, plan: { _id: 'p0' } }));
    assert.equal((await generateAfterAudit(PID, { generator: g, config: on, env: {}, log: quiet })).status, 'exists');
  });
  test('never throws: failures are reported, an in-progress plan counts as existing', async () => {
    const fail = (code) => fakeGen(() => { throw Object.assign(new Error('x'), { code }); });
    assert.deepEqual(await generateAfterAudit(PID, { generator: fail('GENERATION_FAILED'), config: on, env: {}, log: quiet }), { status: 'failed', code: 'GENERATION_FAILED' });
    assert.equal((await generateAfterAudit(PID, { generator: fail('GENERATION_IN_PROGRESS'), config: on, env: {}, log: quiet })).status, 'exists');
  });
  test('off when weekly tasks are disabled or the kill switch is set; bad ids skipped', async () => {
    const g = fakeGen(() => ({ created: true, plan: { _id: 'p' } }));
    assert.equal((await generateAfterAudit(PID, { generator: g, config: { enabled: false }, env: {}, log: quiet })).status, 'off');
    assert.equal((await generateAfterAudit(PID, { generator: g, config: on, env: { WEEKLY_TASKS_AUTO_ON_AUDIT: 'false' }, log: quiet })).status, 'off');
    assert.equal((await generateAfterAudit('nope', { generator: g, config: on, env: {}, log: quiet })).status, 'skipped');
    assert.equal(g.calls.length, 0);
    assert.equal(autoOnAuditEnabled({}), true);
  });
  test('the plan model accepts trigger "audit"', () => {
    const doc = new WeeklyPlan({ projectId: PID, weekKey: '2026-W51', timezone: 'UTC', periodStart: new Date(), periodEnd: new Date(), status: 'generating', trigger: 'audit' });
    assert.equal(doc.validateSync()?.errors?.trigger, undefined);
  });
});
