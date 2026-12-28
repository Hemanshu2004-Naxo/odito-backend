import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, startServer, sentMails, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Real routes, login, validation and database. Emails are caught, never sent. Stripe is not involved in these routes.
const valid = { companyName: ' Acme ', contactName: 'Ann', contactEmail: 'Ann@Acme.test', teamSize: '11-50', projectCount: '3' };

describe('custom plan requests: /api/subscription', () => {
  let ids; let api; let Request;
  before(async () => {
    ids = await openDatabase({ user: {}, other: {}, admin: { roleId: 1 } });
    ({ default: Request } = await import('../model/CustomPlanRequest.js'));
    api = await startServer({ '/api': (await import('./subscriptionRoutes.js')).default });
  });
  after(async () => {
    await api?.close();
    await closeDatabase();
    assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
  });
  beforeEach(async () => { await Request.deleteMany({}); sentMails.length = 0; });

  const submit = (body, as = ids.user) => api.request('POST', '/api/subscription/custom-request', { as, body });
  const mine = async (as) => (await (await api.request('GET', '/api/subscription/custom-request/me', { as })).json()).data;

  test('signed out is 401 on every route', async () => {
    const id = newId();
    for (const [method, path] of [['POST', 'custom-request'], ['GET', 'custom-request/me'], ['POST', `admin/custom-plan-requests/${id}/status`], ['POST', `admin/custom-plan-requests/${id}/notes`]]) {
      assert.equal((await api.request(method, `/api/subscription/${path}`)).status, 401, path);
    }
  });

  test('a valid request is cleaned, saved for the signed-in user, and emailed to the customer and sales', async () => {
    const res = await submit({ ...valid, userId: String(ids.other), status: 'closed' });
    assert.equal(res.status, 201);
    const saved = await Request.findOne().lean();
    assert.deepEqual([String(saved.userId), saved.companyName, saved.contactEmail, saved.projectCount, saved.status], [String(ids.user), 'Acme', 'ann@acme.test', 3, 'pending']);
    assert.deepEqual(sentMails.map((m) => [m.to].flat()[0]), ['ann@acme.test', 'sales@test.local']);
    assert.ok(await mine(ids.user));
    assert.ok(!(await mine(ids.other)));
  });

  test('a second request while one is open is 409; after it is closed a new one is accepted', async () => {
    await submit(valid);
    const again = await submit(valid);
    assert.deepEqual([again.status, (await again.json()).code], [409, 'DUPLICATE_OPEN_REQUEST']);
    await Request.updateMany({}, { status: 'closed' });
    assert.equal((await submit(valid)).status, 201);
    assert.equal(await Request.countDocuments(), 2);
  });

  test('each invalid field is 400 with its own code; nothing is saved or emailed', async () => {
    const cases = {
      INVALID_COMPANY_NAME: { companyName: ' ' }, INVALID_COMPANY_WEBSITE: { companyWebsite: 'acme' }, INVALID_CONTACT_NAME: { contactName: 5 },
      INVALID_CONTACT_EMAIL: { contactEmail: 'ann' }, INVALID_CONTACT_PHONE: { contactPhone: '1'.repeat(41) }, INVALID_TEAM_SIZE: { teamSize: '7' },
      INVALID_PROJECT_COUNT: { projectCount: 0 }, INVALID_REQUIRED_CREDITS: { requiredCredits: 1.5 }, INVALID_REQUIRED_PAGES: { requiredPages: -1 },
      INVALID_FEATURE_REQUIREMENTS: { featureRequirements: ['x'] }, INVALID_BUDGET_RANGE: { budgetRange: 'x' }, INVALID_TIMELINE: { timeline: 'x' },
      INVALID_ADDITIONAL_REQUIREMENTS: { additionalRequirements: 'x'.repeat(2001) },
    };
    for (const [code, change] of Object.entries(cases)) {
      const res = await submit({ ...valid, ...change });
      assert.deepEqual([res.status, (await res.json()).code], [400, code]);
    }
    assert.equal(await Request.countDocuments(), 0);
    assert.equal(sentMails.length, 0);
  });

  test('admin: a customer is 403; an admin changes the status and adds a note that the customer never sees', async () => {
    await submit(valid);
    const { _id } = await Request.findOne().lean();
    const admin = (as, end, body, id = _id) => api.request('POST', `/api/subscription/admin/custom-plan-requests/${id}/${end}`, { as, body });
    assert.equal((await admin(ids.user, 'status', { status: 'closed' })).status, 403);
    assert.equal((await admin(ids.user, 'notes', { note: 'hi' })).status, 403);
    assert.equal((await admin(ids.admin, 'status', { status: 'nope' })).status, 400);
    assert.equal((await admin(ids.admin, 'status', { status: 'closed' }, newId())).status, 404);
    assert.equal((await admin(ids.admin, 'status', { status: 'contacted' })).status, 200);
    assert.equal((await admin(ids.admin, 'notes', { note: 'Call on Monday' })).status, 201);
    const saved = await Request.findById(_id).lean();
    assert.deepEqual([saved.status, saved.statusHistory.length, saved.adminNotes[0].note], ['contacted', 1, 'Call on Monday']);
    assert.doesNotMatch(JSON.stringify(await mine(ids.user)), /Call on Monday/);
  });
});
