import { describe, test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import {
  getAuthorSchemaFix, previewAuthorSchemaFix, approveAuthorSchemaFix, applyAuthorSchemaFix, reverifyAuthorSchemaFix, rollbackAuthorSchemaFix,
  getAuthorProfile, saveAuthorProfile, uploadAuthorPhoto, setAuthorBox,
} from './taskAuthorSchemaFix.js';
import authorProfileService, { AuthorProfileError } from '../../author_schema_fix/service/authorProfileService.js';
import fixPlanService, { FixPlanError } from '../../author_schema_fix/service/fixPlanService.js';
import { PageCrawlError } from '../../author_schema_fix/service/pageCrawl.js';
import wordPressService, { WordPressConnectionError } from '../../external_integration/service/wordPressService.js';
import Task from '../model/Task.js';
import { AuthUtil } from '../../../utils/AuthUtil.js';

/**
 * HTTP rules for the Author & Schema Auto-Fix: project ownership first, one of the seven issue types, shape validation,
 * and the client can name a plan id, the approved fingerprint and issue keys, nothing else (no post, field, node, site).
 * The service is mocked; it has its own tests on a real database.
 */

const taskId = new mongoose.Types.ObjectId().toString();
const PLAN = new mongoose.Types.ObjectId().toString();
const FP = 'b'.repeat(64);
const res = () => { const r = { statusCode: null, body: null, status(c) { r.statusCode = c; return r; }, json(b) { r.body = b; return r; } }; return r; };
const req = (body = {}) => ({ params: { taskId }, body, user: { _id: 'u1' } });
const tick = () => new Promise((r) => setImmediate(r));

let seen; let taskDoc;
const plan = (status, extra = {}) => ({ id: PLAN, status, ...extra });
beforeEach(() => {
  mock.restoreAll();
  seen = { latest: [], startPreview: [], approve: [], apply: [], startReverify: [], rollback: [], runs: [] };
  taskDoc = { _id: taskId, projectId: 'p1', issueKey: 'article_schema', pageUrl: 'https://clinic.example/blog/cataract/', status: 'task_created' };
  mock.method(AuthUtil, 'validateProjectAccess', async () => true);
  mock.method(Task, 'findById', async () => taskDoc);
  mock.method(wordPressService, 'getHydratedConnectionOrThrow', async () => ({ _id: 'c1', site_url: 'https://clinic.example' }));
  mock.method(wordPressService, 'resolvePostIdFromUrl', async () => ({ postId: 42, postType: 'posts' }));
  mock.method(fixPlanService, 'latestPlan', async (input) => { seen.latest.push(input); return plan('previewed'); });
  mock.method(fixPlanService, 'startPreview', async (input) => { seen.startPreview.push(input); return { plan: plan('planning'), run: async () => { seen.runs.push('preview'); } }; });
  mock.method(fixPlanService, 'approvePlan', async (input) => { seen.approve.push(input); return plan('approved'); });
  mock.method(fixPlanService, 'applyPlan', async (input) => { seen.apply.push(input); return { code: 'VERIFYING', plan: plan('verifying') }; });
  mock.method(fixPlanService, 'startReverify', async (input) => { seen.startReverify.push(input); return { plan: plan('verifying', { job: { kind: 'reverify', state: 'running' } }), run: async () => { seen.runs.push('reverify'); } }; });
  mock.method(fixPlanService, 'rollbackFixes', async (input) => { seen.rollback.push(input); return { results: [{ issueKey: 'article_schema', status: 'rolled_back' }], plan: plan('rolled_back') }; });
});

const handlers = [getAuthorSchemaFix, previewAuthorSchemaFix, approveAuthorSchemaFix, applyAuthorSchemaFix, reverifyAuthorSchemaFix, rollbackAuthorSchemaFix, getAuthorProfile, saveAuthorProfile, uploadAuthorPhoto, setAuthorBox];
const goodBody = { planId: PLAN, fingerprint: FP, issueKeys: ['article_schema'] };
const serviceCalls = () => seen.latest.length + seen.startPreview.length + seen.approve.length + seen.apply.length + seen.startReverify.length + seen.rollback.length;

describe('ownership and issue type come first', () => {
  test('a user without access to the task\'s project is refused (403) on every route; no service is called', async () => {
    AuthUtil.validateProjectAccess.mock.mockImplementation(async () => { const e = new Error('no'); e.type = 'ACCESS_DENIED'; throw e; });
    for (const fn of handlers) {
      const r = res(); await fn(req(goodBody), r);
      assert.equal(r.statusCode, 403, fn.name);
    }
    assert.equal(serviceCalls(), 0);
  });

  test('unknown task 404, bad id 400, soft-deleted 404, another issue type 422', async () => {
    Task.findById.mock.mockImplementation(async () => null);
    const a = res(); await previewAuthorSchemaFix(req(), a); assert.equal(a.statusCode, 404);
    const b = res(); await previewAuthorSchemaFix({ params: { taskId: 'zzz' }, body: {}, user: { _id: 'u1' } }, b); assert.equal(b.statusCode, 400);
    Task.findById.mock.mockImplementation(async () => ({ ...taskDoc, isDeleted: true }));
    const c = res(); await previewAuthorSchemaFix(req(), c); assert.equal(c.statusCode, 404);
    Task.findById.mock.mockImplementation(async () => ({ ...taskDoc, issueKey: 'images_missing_alt_text' }));
    const d = res(); await previewAuthorSchemaFix(req(), d);
    assert.deepEqual([d.statusCode, d.body.code], [422, 'FIELD_NOT_WRITABLE']);
    assert.equal(serviceCalls(), 0);
  });

  test('all seven issue types are accepted', async () => {
    for (const issueKey of ['invalid_schema_type', 'article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo', 'multiple_h1_tags', 'heading_hierarchy_skipped']) {
      taskDoc.issueKey = issueKey;
      const r = res(); await getAuthorSchemaFix(req(), r);
      assert.equal(r.statusCode, 200, issueKey);
    }
  });
});

describe('shape validation', () => {
  test('planId, fingerprint and issue keys are checked before the service runs', async () => {
    const cases = [
      [approveAuthorSchemaFix, { fingerprint: FP }], [approveAuthorSchemaFix, { planId: 'x', fingerprint: FP }], [approveAuthorSchemaFix, { planId: PLAN, fingerprint: 'short' }],
      [applyAuthorSchemaFix, {}], [applyAuthorSchemaFix, { planId: { $ne: null } }], [reverifyAuthorSchemaFix, { planId: 5 }],
      [rollbackAuthorSchemaFix, {}], [rollbackAuthorSchemaFix, { issueKeys: [] }], [rollbackAuthorSchemaFix, { issueKeys: ['title_missing'] }],
      [rollbackAuthorSchemaFix, { issueKeys: [{ $gt: '' }] }], [rollbackAuthorSchemaFix, { issueKeys: Array(8).fill('article_schema') }],
    ];
    for (const [fn, body] of cases) {
      const r = res(); await fn(req(body), r);
      assert.equal(r.statusCode, 400, `${fn.name} ${JSON.stringify(body)}`);
      assert.equal(r.body.code, 'INVALID_INPUT');
    }
    assert.equal(serviceCalls(), 0);
  });
});

describe('what reaches the service', () => {
  test('preview: post and site are derived server-side; client fields are ignored; 202 and the job starts after the response', async () => {
    const r = res();
    await previewAuthorSchemaFix(req({ postId: 1, siteUrl: 'https://evil.example', pageUrl: 'https://evil.example/x', ops: [{ op: 'jsonld.remove_node' }] }), r);
    assert.equal(r.statusCode, 202);
    assert.equal(r.body.data.plan.status, 'planning');
    const input = seen.startPreview[0];
    assert.equal(input.postId, 42);
    assert.equal(input.pageUrl, taskDoc.pageUrl);
    assert.equal(input.projectId, 'p1');
    assert.equal(input.connectionId, 'c1');
    assert.equal(input.userId, 'u1');
    assert.deepEqual(Object.keys(input).sort(), ['connection', 'connectionId', 'pageUrl', 'postId', 'projectId', 'taskId', 'userId']);
    assert.deepEqual(seen.runs, [], 'the crawl runs after the response');
    await tick();
    assert.deepEqual(seen.runs, ['preview']);
  });

  test('approve / apply / reverify forward the plan id scoped to this task and project', async () => {
    const a = res(); await approveAuthorSchemaFix(req({ planId: PLAN, fingerprint: FP, approvedBy: 'someone-else' }), a);
    assert.equal(a.statusCode, 200);
    assert.deepEqual(seen.approve[0], { planId: PLAN, projectId: 'p1', taskId, userId: 'u1', fingerprint: FP });
    const b = res(); await reverifyAuthorSchemaFix(req({ planId: PLAN }), b);
    assert.equal(b.statusCode, 202);
    assert.equal(seen.startReverify[0].taskId, taskId);
    await tick(); // let the background run finish inside this test
  });

  test('apply never starts a crawl afterwards: the plan comes back as applied', async () => {
    const r = res(); await applyAuthorSchemaFix(req({ planId: PLAN }), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.data.reverifyStarted, false);
    assert.equal(seen.startReverify.length, 0);
    await tick();
    assert.deepEqual(seen.runs, []);
  });

  test('apply: whatever the outcome, no reverify is started', async () => {
    fixPlanService.applyPlan.mock.mockImplementation(async () => ({ code: 'ROLLED_BACK', plan: plan('rolled_back') }));
    const r = res(); await applyAuthorSchemaFix(req({ planId: PLAN }), r);
    assert.deepEqual([r.statusCode, r.body.data.reverifyStarted, seen.startReverify.length], [200, false, 0]);
    fixPlanService.applyPlan.mock.mockImplementation(async () => ({ code: 'VERIFYING', plan: plan('verifying') }));
    const r2 = res(); await applyAuthorSchemaFix(req({ planId: PLAN }), r2);
    assert.deepEqual([r2.statusCode, r2.body.data.code, r2.body.data.reverifyStarted, seen.startReverify.length], [200, 'VERIFYING', false, 0]);
  });

  test('rollback: de-duplicated issue keys; confirmed on the live read, no crawl afterwards', async () => {
    const r = res(); await rollbackAuthorSchemaFix(req({ issueKeys: ['article_schema', 'article_schema', 'author_photo'], recordId: 'x' }), r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(seen.rollback[0].issueKeys, ['article_schema', 'author_photo']);
    assert.equal(seen.rollback[0].taskId, taskId);
    assert.equal(r.body.data.reverifyStarted, false);
    assert.equal(seen.startReverify.length, 0);
    const single = res(); await rollbackAuthorSchemaFix(req({ issueKey: 'multiple_h1_tags' }), single);
    assert.deepEqual(seen.rollback[1].issueKeys, ['multiple_h1_tags']);
    const whole = res(); await rollbackAuthorSchemaFix(req({ all: true }), whole);
    assert.equal(whole.statusCode, 200);
    assert.deepEqual(seen.rollback[2].issueKeys, ['invalid_schema_type', 'article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo', 'multiple_h1_tags', 'heading_hierarchy_skipped'], 'the whole fix');
    await tick();
  });

  test('rollback of something already rolled back starts no crawl', async () => {
    fixPlanService.rollbackFixes.mock.mockImplementation(async () => ({ results: [], plan: null, alreadyRolledBack: true }));
    const r = res(); await rollbackAuthorSchemaFix(req({ issueKeys: ['article_schema'] }), r);
    assert.deepEqual([r.statusCode, r.body.data.alreadyRolledBack, r.body.data.reverifyStarted, seen.startReverify.length], [200, true, false, 0]);
  });
});

describe('errors', () => {
  test('a page on another site is refused before anything is read or written', async () => {
    wordPressService.getHydratedConnectionOrThrow.mock.mockImplementation(async () => ({ _id: 'c1', site_url: 'https://other.example' }));
    const r = res(); await previewAuthorSchemaFix(req(), r);
    assert.deepEqual([r.statusCode, r.body.code], [422, 'PAGE_NOT_ON_SITE']);
    assert.equal(seen.startPreview.length, 0);
  });

  test('no WordPress post behind the page -> 404 POST_NOT_FOUND', async () => {
    wordPressService.resolvePostIdFromUrl.mock.mockImplementation(async () => null);
    const r = res(); await previewAuthorSchemaFix(req(), r);
    assert.deepEqual([r.statusCode, r.body.code], [404, 'POST_NOT_FOUND']);
  });

  test('service errors keep their status and code; WordPress connection errors theirs; anything else is a plain 500', async () => {
    fixPlanService.startPreview.mock.mockImplementation(async () => { throw new FixPlanError('FIX_BUSY', 'Odito is already working on this page.'); });
    const a = res(); await previewAuthorSchemaFix(req(), a);
    assert.deepEqual([a.statusCode, a.body.code], [409, 'FIX_BUSY']);
    fixPlanService.applyPlan.mock.mockImplementation(async () => { throw new FixPlanError('PLAN_NOT_FOUND', 'This fix plan was not found.', 404); });
    const b = res(); await applyAuthorSchemaFix(req({ planId: PLAN }), b);
    assert.deepEqual([b.statusCode, b.body.code], [404, 'PLAN_NOT_FOUND']);
    fixPlanService.startReverify.mock.mockImplementation(async () => { throw new PageCrawlError('CRAWL_BUSY', 'busy', 409); });
    const c = res(); await reverifyAuthorSchemaFix(req({ planId: PLAN }), c);
    assert.deepEqual([c.statusCode, c.body.code], [409, 'CRAWL_BUSY']);
    wordPressService.getHydratedConnectionOrThrow.mock.mockImplementation(async () => { throw new WordPressConnectionError('NOT_CONNECTED', 'No WordPress connection exists for this project.', 404); });
    const d = res(); await rollbackAuthorSchemaFix(req({ issueKeys: ['article_schema'] }), d);
    assert.deepEqual([d.statusCode, d.body.code], [404, 'NOT_CONNECTED']);
    wordPressService.getHydratedConnectionOrThrow.mock.mockImplementation(async () => { throw new Error('mongo exploded at 10.0.0.5'); });
    const e = res(); await applyAuthorSchemaFix(req({ planId: PLAN }), e);
    assert.equal(e.statusCode, 500);
    assert.equal(JSON.stringify(e.body).includes('10.0.0.5'), false);
  });
});

describe('author profile routes: the post comes from the task, the client names only the author and the fields', () => {
  const HASH = 'c'.repeat(64);
  const author = { userId: 7, editable: true, values: {}, profileHash: HASH };
  let calls;
  beforeEach(() => {
    calls = [];
    mock.method(authorProfileService, 'readProfile', async (input) => { calls.push(['read', input]); return { authors: [author], topicSuggestions: ['Technical SEO'], siteName: 'Clinic' }; });
    mock.method(authorProfileService, 'saveProfile', async (input) => { calls.push(['save', input]); return { author, changed: ['job_title'] }; });
    mock.method(authorProfileService, 'uploadPhoto', async (input) => { calls.push(['photo', input]); return { author, mediaId: 5 }; });
    mock.method(authorProfileService, 'setAuthorBox', async (input) => { calls.push(['box', input]); return { author }; });
  });

  test('read: the task\'s post (42), never one from the client', async () => {
    const r = res(); await getAuthorProfile(req({ postId: 999 }), r);
    assert.equal(r.statusCode, 200);
    assert.equal(calls[0][1].postId, 42);
    assert.deepEqual(r.body.data.topicSuggestions, ['Technical SEO']);
  });

  test('save: then a new preview starts in the background; nothing changed -> no preview', async () => {
    const r = res(); await saveAuthorProfile(req({ userId: '7', fields: { job_title: 'SEO Lead' }, expectedHash: HASH, postId: 999 }), r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual([calls[0][1].postId, calls[0][1].userId, calls[0][1].expectedHash], [42, 7, HASH]);
    assert.equal(r.body.data.previewStarted, true);
    assert.equal(seen.startPreview.length, 1);
    await tick();
    assert.deepEqual(seen.runs, ['preview']);
    authorProfileService.saveProfile.mock.mockImplementation(async () => ({ author, changed: [] }));
    const same = res(); await saveAuthorProfile(req({ userId: 7, fields: { job_title: 'SEO Lead' }, expectedHash: HASH }), same);
    assert.equal(same.body.data.previewStarted, false);
    assert.equal(seen.startPreview.length, 1);
  });

  test('a job already running: the save stands, the preview is reported as not started', async () => {
    fixPlanService.startPreview.mock.mockImplementation(async () => { throw new FixPlanError('FIX_BUSY', 'busy', 409); });
    const r = res(); await saveAuthorProfile(req({ userId: 7, fields: { job_title: 'SEO Lead' }, expectedHash: HASH }), r);
    assert.deepEqual([r.statusCode, r.body.data.previewStarted, r.body.data.previewError], [200, false, 'FIX_BUSY']);
  });

  test('bad user ids and a non-boolean enabled are 400; field errors come back per field', async () => {
    for (const userId of [undefined, 0, -1, '7a', { $gt: 0 }, 1.5]) {
      const r = res(); await saveAuthorProfile(req({ userId, fields: {}, expectedHash: HASH }), r);
      assert.equal(r.statusCode, 400, JSON.stringify(userId));
    }
    const b = res(); await setAuthorBox(req({ userId: 7, enabled: 'yes' }), b);
    assert.equal(b.statusCode, 400);
    authorProfileService.saveProfile.mock.mockImplementation(async () => { throw new AuthorProfileError('INVALID_VALUE', 'Some fields need a change.', 422, { fields: { display_name: 'Enter the author\'s real name.' } }); });
    const f = res(); await saveAuthorProfile(req({ userId: 7, fields: { display_name: 'admin' }, expectedHash: HASH }), f);
    assert.deepEqual([f.statusCode, f.body.code, f.body.fields], [422, 'INVALID_VALUE', { display_name: 'Enter the author\'s real name.' }]);
    authorProfileService.saveProfile.mock.mockImplementation(async () => { throw new AuthorProfileError('PROFILE_CHANGED', 'changed', 409); });
    const c = res(); await saveAuthorProfile(req({ userId: 7, fields: { job_title: 'x' }, expectedHash: HASH }), c);
    assert.deepEqual([c.statusCode, c.body.code], [409, 'PROFILE_CHANGED']);
    assert.equal(seen.startPreview.length, 0);
  });

  test('photo and author box: the uploaded file and the toggle reach the service; a preview follows', async () => {
    const file = { buffer: Buffer.from('x'), mimetype: 'image/png' };
    const p = res(); await uploadAuthorPhoto({ ...req({ userId: '7', expectedHash: HASH }), file }, p);
    assert.equal(p.statusCode, 200);
    assert.equal(calls.find((c) => c[0] === 'photo')[1].file, file);
    const b = res(); await setAuthorBox(req({ userId: 7, enabled: true }), b);
    assert.equal(b.statusCode, 200);
    assert.deepEqual(calls.find((c) => c[0] === 'box')[1].enabled, true);
    assert.equal(seen.startPreview.length, 2);
  });
});
