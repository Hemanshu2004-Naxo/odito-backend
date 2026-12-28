import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Real routes, controller, history service and database: a task may only use a recommendation of its own project.
describe('/api/tasks: the recommendation must belong to the task\'s project', () => {
  const SECRET = 'Text written for another customer';
  const PAGE = 'https://site.test/page';
  let ids; let mine; let theirs; let api; let Task; let Recommendation; let ownRec; let foreignRec; let n = 0;

  const addRecommendation = (projectId, text) => Recommendation.create({
    projectId, fingerprint: `fp-${n += 1}`, recommendationHash: `hash-${n}`, ruleId: 'meta_description_missing', category: 'on_page',
    sections: { whyThisMatters: text, recommendedFix: text, implementationExample: { type: 'text', content: text }, contentRewrite: { optimized: text } },
  });

  before(async () => {
    ids = await openDatabase({ owner: {}, other: {} });
    ({ default: Task } = await import('../model/Task.js'));
    ({ default: Recommendation } = await import('../../recommendations/model/Recommendation.js'));
    await Promise.all([Task.init(), Recommendation.init()]);
    api = await startServer({ '/api/tasks': (await import('./taskRoutes.js')).default });
  });
  after(async () => {
    await api?.close();
    await closeDatabase();
    assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
  });
  beforeEach(async () => {
    mine = await addProject(ids.owner);
    theirs = await addProject(ids.other);
    ownRec = await addRecommendation(mine, 'My own meta description');
    foreignRec = await addRecommendation(theirs, SECRET);
  });

  const create = (fields) => api.request('POST', '/api/tasks', { as: ids.owner, body: { projectId: String(mine), issueKey: 'meta_description_missing', pageUrl: PAGE, ...fields } });
  const patch = (task, fields) => api.request('PATCH', `/api/tasks/${task._id}/status`, { as: ids.owner, body: fields });
  const addTask = (fields = {}) => Task.create({ projectId: mine, issueKey: 'meta_description_missing', issueName: 'x', pageUrl: PAGE, status: 'task_created', origin: 'manual', ...fields });
  const refused = async (res) => {
    const text = await res.text();
    assert.equal(res.status, 422, text);
    assert.ok(!text.includes(SECRET), 'the other project\'s text is not returned');
  };

  test('POST refuses another project\'s recommendation in any status, and stores nothing', async () => {
    for (const status of ['implemented', 'task_created', undefined]) await refused(await create({ status, recommendationId: String(foreignRec._id) }));
    assert.equal(await Task.countDocuments({ projectId: mine }), 0);
  });

  test('PATCH refuses another project\'s recommendation, and the task stays as it was', async () => {
    const task = await addTask();
    await refused(await patch(task, { status: 'implemented', recommendationId: String(foreignRec._id) }));
    const after = await Task.findById(task._id).lean();
    assert.deepEqual([after.status, after.fixHistory.length, after.recommendationId ?? null], ['task_created', 0, null]);
  });

  test('PATCH also refuses one that was stored on the task before this check existed', async () => {
    const task = await addTask({ recommendationId: foreignRec._id });
    await refused(await patch(task, { status: 'implemented' }));
    const linked = await api.request('PATCH', `/api/tasks/${task._id}/link-recommendation`, { as: ids.owner, body: { recommendationId: String(ownRec._id) } });
    assert.equal(linked.status, 200, 'linking an own recommendation repairs the task');
    assert.equal((await patch(task, { status: 'implemented' })).status, 200);
  });

  test('the owner creates an implemented task with their own recommendation: its text is frozen in the history', async () => {
    const res = await create({ status: 'implemented', recommendationId: String(ownRec._id) });
    assert.equal(res.status, 201);
    const { data } = await res.json();
    assert.equal(data.fixHistory[0].fixApplied.snapshot.recommendedFix, 'My own meta description');
    assert.deepEqual(data.fixHistory[0].fixApplied.expectedAfterValue, { type: 'meta_description', metaDescription: 'My own meta description' });
  });

  test('the owner marks a task as implemented, with a new recommendation, the stored one, or none', async () => {
    const fresh = await addTask();
    let res = await patch(fresh, { status: 'implemented', recommendationId: String(ownRec._id) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data.fixHistory[0].fixApplied.snapshot.recommendedFix, 'My own meta description');

    const stored = await addTask({ pageUrl: `${PAGE}/2`, recommendationId: ownRec._id });
    res = await patch(stored, { status: 'implemented' });
    assert.equal((await res.json()).data.fixHistory[0].fixApplied.snapshot.recommendedFix, 'My own meta description');

    const none = await addTask({ pageUrl: `${PAGE}/3` });
    res = await patch(none, { status: 'implemented' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data.fixHistory[0].fixApplied.snapshot, null);
  });

  test('a recommendation that has expired since does not block the owner', async () => {
    const task = await addTask({ recommendationId: newId() });
    assert.equal((await patch(task, { status: 'implemented' })).status, 200);
    assert.equal((await create({ pageUrl: `${PAGE}/4`, recommendationId: String(newId()) })).status, 201);
  });

  test('the other status changes do not look at the recommendation', async () => {
    const task = await addTask({ status: 'implemented', recommendationId: foreignRec._id });
    assert.equal((await patch(task, { status: 'reopened' })).status, 200);
  });
});
