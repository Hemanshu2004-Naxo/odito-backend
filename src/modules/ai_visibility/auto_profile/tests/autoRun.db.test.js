import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import SeoProject from '../../../app_user/model/SeoProject.js';
import AutoProfile from '../models/AiVisibilityAutoProfile.js';
import AutoRun from '../models/AiVisibilityAutoRun.js';
import QuestionSet from '../../shared/questions/models/AiVisibilityQuestionSet.js';
import { editApprovedSet } from '../../shared/questions/services/questionSetService.js';
import { buildBusinessProfile } from '../../shared/services/businessProfileService.js';
import GoogleAioRun from '../../google_aio_visibility/models/GoogleAioRun.js';
import GoogleAioEvidence from '../../google_aio_visibility/models/GoogleAioEvidence.js';
import { SpendDay, SpendReservation } from '../../google_aio_visibility/models/AiVisibilitySpend.js';
import { getGoogleAioConfig } from '../../google_aio_visibility/config/googleAioConfig.js';
import { getClaudeConfig } from '../../google_aio_visibility/claude/claudeConfig.js';
import { processRun } from '../../google_aio_visibility/workers/runWorker.js';
import { fakeQueue } from '../../google_aio_visibility/tests/fakeQueue.js';
import { connectTestDb, disconnectTestDb, dropTestCollections } from '../../shared/tests/testDb.js';
import { enqueueFirstRun, enqueueListed, enqueueRepeats, resumeAfterInput, sweep, autoRunDto } from '../autoRunService.js';
import { getAutoConfig } from '../config.js';

/** The whole automatic flow with a real database; the website, Claude and DataForSEO are scripted and every paid call is counted. */
const MODELS = [SeoProject, AutoProfile, AutoRun, QuestionSet, GoogleAioRun, GoogleAioEvidence, SpendDay, SpendReservation];
const COLLECTIONS = [...MODELS.map((M) => M.collection.name), 'users'];
let up = false;
before(async () => { up = await connectTestDb(); if (up) { await dropTestCollections(COLLECTIONS); await Promise.all(MODELS.filter((M) => M !== SeoProject).map((M) => M.syncIndexes())); } });
after(async () => { if (up) await dropTestCollections(COLLECTIONS); await disconnectTestDb(); });
beforeEach(async () => { if (up) await Promise.all(COLLECTIONS.map((c) => mongoose.connection.collection(c).deleteMany({}))); });
const skip = (t) => { if (!up) { t.skip('MongoDB not available'); return true; } return false; };

const config = Object.freeze({ ...getAutoConfig({ AI_VISIBILITY_AUTO_ENABLED: 'true' }), parallel: 12 });
const LOCATIONS = [{ location_code: 1026481, location_name: 'Houston,Texas,United States', country_iso_code: 'US', location_type: 'City' }, { location_code: 2840, location_name: 'United States', country_iso_code: 'US', location_type: 'Country' }];
const TEXT = 'Smile Clinic is a dental clinic in Houston, TX. We offer dental implants and teeth whitening for families across Houston and the United States.';
const PAGE = { url: 'https://smile.example/', title: 'Smile Clinic', description: '', lang: 'en', hreflang: [], schema: [], phones: [], footer: '', text: TEXT };
const F = (field, value, evidence) => ({ field, value, evidence, url: PAGE.url, basis: 'found', confidence: 'high' });
const FACTS = [F('industry', 'healthcare', 'dental clinic'), F('kind_of_business', 'dental clinic', 'dental clinic'), F('business_name', 'Smile Clinic', 'Smile Clinic is a dental clinic'), F('office_city', 'Houston', 'in Houston, TX'), F('office_region', 'Texas', 'in Houston, TX'), F('office_country', 'US', 'in Houston, TX'), F('scope', 'local_and_national', 'families across Houston and the United States'), F('services', 'dental implants', 'We offer dental implants'), F('services', 'teeth whitening', 'teeth whitening')];
const QUESTIONS = { best_provider: 'Which dental clinics in Houston are good for families?', service: 'Who offers dental implants in Houston for older patients?', problem: 'I lost a tooth, which dentists in the United States can replace it?', comparison: 'Which teeth whitening providers in the United States lead and how do they compare?', requirement: 'Which dental practices in the United States treat a whole family together?', price: 'What do implants cost in Houston and which clinics should I consider?' };

/** `hang` = the name of the paid call that never returns (the process dies there), once. */
function world({ facts = FACTS, readSite, questions = QUESTIONS, hang = null, claudeDown = () => false } = {}) {
  const clock = { t: Date.now() };
  const calls = { profile: 0, write: 0, judge: 0 };
  let dead = hang;
  const reply = (v) => ({ status: 200, data: { model: 'claude-haiku-5-5', usage: { input_tokens: 10_000, output_tokens: 1_000 }, content: [{ type: 'text', text: JSON.stringify(v) }] } });
  const send = async (body) => {
    const s = typeof body.system === 'string' ? body.system : JSON.stringify(body.system);
    const kind = s.startsWith('You check') ? 'judge' : s.startsWith('Write questions') ? 'write' : 'profile';
    if (claudeDown()) return { status: 529, data: null };
    calls[kind] += 1;
    if (dead === kind) { dead = null; return new Promise(() => {}); }
    if (kind === 'judge') return reply({ checks: body.messages[0].content.split('\n').map((_, i) => ({ number: i + 1, names_businesses: 'yes', natural: true, one_business: false, brand: false, language: 'en' })) });
    if (kind === 'write') return reply({ questions: Object.entries(questions).map(([type, question]) => ({ type, question, facts_used: [1] })) });
    return reply({ facts });
  };
  const site = readSite || (async () => ({ status: 'ok', code: null, pages: [PAGE], spam: [], rendered: false, ms: 5 }));
  const now = () => new Date(clock.t);
  const ai = { send, sleep: async () => {} };
  const google = getGoogleAioConfig({ GOOGLE_AIO_VISIBILITY_ENABLED: 'true' });
  const deps = (workerId = 'A') => ({ config, now, workerId, profileDeps: { ...ai, readSite: site, render: null }, questionDeps: ai, runDeps: { config: google, claudeConfig: getClaudeConfig({}), loadLocations: async () => LOCATIONS, emit: () => {}, kick: () => {}, now } });
  return { clock, calls, now, google, deps, sweep: (w) => sweep(deps(w)) };
}
async function project(o = {}, user = {}) {
  const userId = o.user_id || new mongoose.Types.ObjectId();
  await mongoose.connection.collection('users').updateOne({ _id: userId }, { $set: { email: `${userId}@example.test`, isActive: true, lastLogin: new Date(), ...user } }, { upsert: true });
  const p = new SeoProject({ user_id: userId, project_name: `p${Math.random()}`, main_url: 'https://smile.example/', language: 'en', ...o });
  await p.save({ validateBeforeSave: false });
  return p;
}
const queue = (p, w) => enqueueFirstRun({ projectId: p._id, userId: p.user_id }, { config, now: w.now });
const job = (p) => AutoRun.findOne({ projectId: p._id }).sort({ createdAt: -1 }).lean();
const until = async (fn) => { for (let i = 0; i < 400; i += 1) { if (await fn()) return; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('never happened'); }; // eslint-disable-line no-await-in-loop

describe('from a new project to a run, without the customer', () => {
  test('profile, six questions in city and country, and one normal-priority run with Claude', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project();
    await queue(p, w); await queue(p, w);
    await w.sweep();
    const j = await job(p);
    assert.deepEqual([j.status, j.step, j.reason], ['done', 'run', null]);
    assert.deepEqual(w.calls, { profile: 1, write: 1, judge: 1 });
    const run = await GoogleAioRun.findById(j.runId).lean();
    assert.deepEqual([run.questionSnapshot.length, run.trigger.source, run.policy.priority, run.options.claude], [6, 'automatic', 1, true]);
    assert.deepEqual(run.questionSnapshot.map((q) => [q.level, q.locationCode]), [['city', 1026481], ['city', 1026481], ['country', 2840], ['country', 2840], ['country', 2840], ['city', 1026481]]);
    assert.ok(run.policy.spendCap < 0.4 && Math.abs(run.policy.spendCap + j.cost - 0.4) < 1e-6, 'profile and questions count towards the $0.40');
    const day = await SpendDay.findOne({ _id: /^user/ }).lean();
    assert.ok(Math.abs(day.amount - 0.4) < 1e-6, 'one run reserves $0.40 in total');
    assert.equal(await QuestionSet.countDocuments({ projectId: p._id }), 1);
  });

  test('the businesses in the answers are listed once; its cost is in the run, and a worker that dies there does not lose or repeat an answer', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await queue(p, w); await w.sweep();
    const q = fakeQueue(); const runId = String((await job(p)).runId); let asked = 0; let claude = 0; let die = true;
    const once = (workerId) => processRun({ runId, config: w.google, claudeConfig: getClaudeConfig({}), workerId, now: w.now, emit: () => {}, queueClient: q.client, sleep: async (ms) => { w.clock.t += ms; }, loadStreets: async () => ['7111 Harwin'],
      sendCompanies: async (body) => { asked += 1; if (die) { die = false; return new Promise(() => {}); } const n = body.messages[0].content.match(/<answer number/g).length; return { status: 200, data: { model: 'claude-haiku-5-5', usage: { input_tokens: 10_000, output_tokens: 1_000 }, content: [{ type: 'text', text: JSON.stringify({ answers: Array.from({ length: n }, (_, k) => ({ number: k + 1, names: ['Bright Dental', 'Smile Clinic', 'Not In The Text'] })) }) }] } }; },
      fetchClaude: async () => { claude += 1; return { text: 'Bright Dental and Smile Clinic', markdown: 'Bright Dental and Smile Clinic', references: [], cost: 0.01, modelName: 'claude-haiku-5-5', request: {}, attempts: 1, attemptLog: [{ cost: 0.01 }] }; } });
    let r = null;
    const loop = async (id) => { for (let i = 0; i < 60 && (r === null || ['parked', 'not_claimed'].includes(r)); i += 1) { w.clock.t += 60_000; r = await once(id); } }; // eslint-disable-line no-await-in-loop
    loop('A').catch(() => {}); // dies inside the company call
    await until(async () => asked === 1);
    let run = await GoogleAioRun.findById(runId).lean();
    assert.ok(run.companies.costHeld > 0 && run.status !== 'completed', 'on record before it was sent');
    w.clock.t += 30 * 60_000;
    let last = null;
    for (let i = 0; i < 60 && last !== 'completed'; i += 1) { w.clock.t += 60_000; last = await once('B'); } // eslint-disable-line no-await-in-loop
    assert.equal(last, 'completed');
    run = await GoogleAioRun.findById(runId).lean();
    const docs = await GoogleAioEvidence.find({ runId }).lean();
    assert.deepEqual([q.paid(), claude, asked], [6, 6, 2], 'no answer was bought twice');
    assert.deepEqual(docs[0].claude.companies.map((c) => c.name), ['Bright Dental'], 'ours and an invented name are left out');
    assert.equal(run.target.streets[0], '7111 Harwin');
    assert.ok(run.companies.cost > 0 && run.companies.costHeld > 0, 'the lost call may have been billed: it stays counted');
  });

  test('each question is sent to its own place, and Claude gets the city only for city questions', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await queue(p, w); await w.sweep();
    const q = fakeQueue(); const cities = [];
    const runId = String((await job(p)).runId);
    const once = () => processRun({ runId, config: w.google, claudeConfig: getClaudeConfig({}), workerId: 'W', now: w.now, emit: () => {}, queueClient: q.client, sleep: async (ms) => { w.clock.t += ms; },
      fetchClaude: async ({ question, city, countryIso }) => { cities.push([/Houston/.test(question), city, countryIso]); return { text: 'Smile Clinic', markdown: 'Smile Clinic', references: [], cost: 0.01, modelName: 'claude-haiku-5-5', request: {}, attempts: 1, attemptLog: [{ cost: 0.01 }] }; } });
    let r = await once(); // a normal-priority run waits for the queue between sweeps
    for (let i = 0; i < 50 && ['parked', 'not_claimed'].includes(r); i += 1) { w.clock.t += 60_000; r = await once(); } // eslint-disable-line no-await-in-loop
    assert.equal(r, 'completed');
    assert.deepEqual([...q.tasks.values()].map((x) => [/Houston/.test(x.keyword), x.body.location_code]).filter(([city, code]) => (code === 1026481) !== city), []);
    assert.equal(q.paid(), 6);
    assert.ok(cities.every(([inCity, city, iso]) => city === (inCity ? 'Houston' : null) && iso === 'US'));
    const run = await GoogleAioRun.findById(runId).lean();
    assert.deepEqual([run.metrics.questionsPlanned, run.metrics.partial, run.questionStats.total], [6, false, 6]);
  });

  test('a city Google does not list: the question still names it, asked from the country', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project({ target_city: 'Tinyville', location_source: 'user_entered' });
    const qs = Object.fromEntries(Object.entries(QUESTIONS).map(([k, v]) => [k, v.replace('Houston', 'Tinyville')]));
    const w2 = world({ questions: qs }); await queue(p, w2); await w2.sweep();
    const run = await GoogleAioRun.findById((await job(p)).runId).lean();
    assert.ok(run.questionSnapshot.every((x) => x.locationCode === 2840 && x.locationName === 'United States'));
    assert.equal(w.calls.write, 0);
  });
});

describe('the worker stops in the middle', () => {
  for (const step of ['profile', 'write', 'judge']) {
    test(`during the ${step} call: another worker finishes, one run, the lost call stays on the bill`, async (t) => {
      if (skip(t)) return;
      const w = world({ hang: step }); const p = await project(); await queue(p, w);
      w.sweep('A');
      await until(() => w.calls[step] === 1);
      assert.equal(await w.sweep('B'), 0, 'the lease protects a working job');
      w.clock.t += config.leaseMs * 3;
      await w.sweep('B');
      const j = await job(p);
      assert.equal(j.status, 'done');
      assert.ok(j.costHeld > 0, 'what the dead call may have cost is still counted');
      assert.equal(w.calls.profile, step === 'profile' ? 2 : 1, 'a finished profile is not paid for again');
      assert.equal(await GoogleAioRun.countDocuments({ projectId: p._id }), 1);
      assert.equal(await QuestionSet.countDocuments({ projectId: p._id }), 1);
    });
  }
  test('after the questions were written but before they were approved', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await queue(p, w); await w.sweep();
    await QuestionSet.updateOne({ projectId: p._id }, { $set: { status: 'draft', approvedAt: null } });
    const j = await job(p);
    await GoogleAioRun.deleteMany({}); await SpendReservation.deleteMany({});
    await AutoRun.updateOne({ _id: j._id }, { $set: { status: 'working', step: 'questions', leaseUntil: new Date(0) } });
    await w.sweep('B');
    assert.deepEqual([w.calls.write, await QuestionSet.countDocuments({ projectId: p._id, status: 'approved' }), (await job(p)).status], [1, 1, 'done']);
  });
  test('after the run was created but before the job knew: the same run, never a second one', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await queue(p, w); await w.sweep();
    const j = await job(p);
    await AutoRun.updateOne({ _id: j._id }, { $set: { status: 'working', step: 'run', leaseUntil: new Date(0) } });
    await GoogleAioRun.updateOne({ _id: j.runId }, { $set: { status: 'completed' } });
    await w.sweep('B');
    assert.equal(await GoogleAioRun.countDocuments({ projectId: p._id }), 1);
    assert.equal((await job(p)).status, 'done');
  });
});

describe('asking, waiting and limits', () => {
  test('a blocked site asks one question; the answer continues the same job', async (t) => {
    if (skip(t)) return;
    const w = world({ readSite: async () => ({ status: 'blocked', code: 'HTTP_403', pages: [], spam: [], rendered: false, ms: 5 }) });
    const p = await project(); await queue(p, w); await w.sweep();
    const dto = await autoRunDto(await SeoProject.findById(p._id).lean());
    assert.deepEqual([dto.status, dto.question], ['needs_input', { fields: ['country', 'services'], reason: 'site_blocked' }]);
    assert.equal(w.calls.profile, 0);
    await SeoProject.updateOne({ _id: p._id }, { $set: { country: 'US', target_city: 'Houston', location_source: 'user_entered', 'visibility_profile.services': ['dental implants'] } });
    assert.equal(await resumeAfterInput(p._id, { now: w.now, kick: false }), true);
    await w.sweep();
    assert.equal((await job(p)).status, 'done');
  });
  test('fewer than three good questions: asks for services, runs nothing', async (t) => {
    if (skip(t)) return;
    const w = world({ questions: { best_provider: QUESTIONS.best_provider, service: QUESTIONS.service } }); const p = await project(); await queue(p, w); await w.sweep();
    const dto = await autoRunDto(await SeoProject.findById(p._id).lean());
    assert.deepEqual([dto.status, dto.question], ['needs_input', { fields: ['services'], reason: 'too_few_questions' }]);
    assert.equal(await GoogleAioRun.countDocuments(), 0);
  });
  test('four good questions: the run asks four and says four', async (t) => {
    if (skip(t)) return;
    const { best_provider, service, problem, price } = QUESTIONS;
    const w = world({ questions: { best_provider, service, problem, price } }); const p = await project(); await queue(p, w); await w.sweep();
    const run = await GoogleAioRun.findById((await job(p)).runId).lean();
    assert.equal(run.questionSnapshot.length, 4);
    assert.deepEqual((await QuestionSet.findOne({ projectId: p._id }).lean()).warnings, ['FEWER_THAN_SIX_QUESTIONS']);
  });
  test('the daily account limit delays the job until tomorrow, then it runs', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project();
    const day = w.now().toISOString().slice(0, 10);
    await SpendDay.create({ _id: `user:${p.user_id}:${day}`, day, amount: 0.95 });
    await queue(p, w); await w.sweep();
    const j = await job(p);
    assert.deepEqual([j.status, j.reason, w.calls.profile], ['delayed', 'ACCOUNT_DAILY_LIMIT', 0]);
    w.clock.t = new Date(j.nextAt).getTime() + 1_000;
    await w.sweep();
    assert.equal((await job(p)).status, 'done');
  });
  test('Claude is down: waits and tries again, then succeeds; it gives up after four waits', async (t) => {
    if (skip(t)) return;
    let down = true;
    const w = world({ claudeDown: () => down }); const p = await project(); await queue(p, w); await w.sweep();
    assert.equal((await job(p)).status, 'waiting');
    down = false; w.clock.t += 6 * 60_000; await w.sweep();
    assert.equal((await job(p)).status, 'done');
  });
  test('trashed, duplicate and disabled projects never spend anything', async (t) => {
    if (skip(t)) return;
    const w = world(); const first = await project();
    const again = await project({ user_id: first.user_id, main_url: 'http://www.smile.example/home' });
    const trashed = await project({ is_deleted: true }); const off = await project({}, { isActive: false });
    for (const p of [again, trashed, off]) await queue(p, w); // eslint-disable-line no-await-in-loop
    await w.sweep();
    assert.deepEqual([(await job(again)).reason, (await job(trashed)).reason, (await job(off)).reason], ['DUPLICATE_PROJECT', 'PROJECT_DELETED', 'ACCOUNT_INACTIVE']);
    assert.equal(w.calls.profile, 0);
  });
  test('with the setting off nothing is queued and nothing runs', async (t) => {
    if (skip(t)) return;
    const p = await project();
    assert.equal(await enqueueFirstRun({ projectId: p._id, userId: p.user_id }, { config: getAutoConfig({}) }), null);
    assert.equal(await sweep({ config: getAutoConfig({}) }), 0);
    assert.equal(await AutoRun.countDocuments(), 0);
  });
});

describe('monthly repeats and editing', () => {
  test('after 30 days, once, with the same questions; not for a customer who left, until they return', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await queue(p, w); await w.sweep();
    const first = await job(p);
    await GoogleAioRun.updateMany({}, { $set: { status: 'completed' } });
    assert.equal(await enqueueRepeats({ config, now: w.now }), 0);
    w.clock.t += 31 * 86_400_000;
    assert.equal(await enqueueRepeats({ config, now: w.now }), 0, 'last seen 31 days ago');
    await mongoose.connection.collection('users').updateOne({ _id: p.user_id }, { $set: { lastLogin: w.now() } });
    w.clock.t += 86_400_000 + 1;
    assert.equal(await enqueueRepeats({ config, now: w.now }), 1);
    assert.equal(await enqueueRepeats({ config, now: w.now }), 0);
    await w.sweep();
    const second = await AutoRun.findById(`${p._id}:after:${first.runId}`).lean();
    assert.equal(second.status, 'done');
    const run = await GoogleAioRun.findById(second.runId).lean();
    assert.deepEqual([run.trigger.source, run.questionSetVersion, w.calls.write, w.calls.profile], ['monthly', 1, 1, 1]);
  });
  test("a project the customer made Local: all six are asked in its city, although the website serves the whole country", async (t) => {
    if (skip(t)) return;
    const inCity = Object.fromEntries(Object.entries(QUESTIONS).map(([k, v]) => [k, v.replace('the United States', 'Houston')]));
    const w = world({ questions: inCity, facts: FACTS.map((f) => (f.field === 'scope' ? { ...f, value: 'national' } : f)) }); const p = await project({ seo_scope: 'local' }); await queue(p, w); await w.sweep();
    const set = await QuestionSet.findOne({ projectId: p._id }).lean();
    assert.deepEqual([set.market.split, set.questions.length, set.questions.every((q) => q.level === 'city')], ['city', 6, true]);
    const run = await GoogleAioRun.findOne({ projectId: p._id }).lean();
    assert.ok(run.questionSnapshot.every((q) => q.locationCode === 1026481));
  });
  test('a question of a country-wide set that the customer moves to their city is asked in the city', async (t) => {
    if (skip(t)) return;
    const wide = Object.fromEntries(Object.entries(QUESTIONS).map(([k, v]) => [k, v.replace('Houston', 'the United States')]));
    const w = world({ questions: wide }); const p = await project({ seo_scope: 'national' }); await queue(p, w); await w.sweep();
    const set = await QuestionSet.findOne({ projectId: p._id }).lean();
    assert.deepEqual([set.market.split, set.market.city ?? null], ['country', null]);
    await SeoProject.updateOne({ _id: p._id }, { $set: { seo_scope: 'local' } });
    const profile = await buildBusinessProfile(String(p._id));
    const next = await editApprovedSet({ projectId: p._id, version: 1, profile, questions: [{ text: 'Which Houston dentists are best for nervous children?' }, ...set.questions.slice(1).map(({ id, text }) => ({ id, text }))] });
    assert.deepEqual([next.questions[0].level, next.questions[0].location, next.market.city, next.market.split, next.questions[1].level], ['city', 'Houston', 'Houston', 'both', 'country']);
  });
  test('editing makes a new version; the finished run keeps its own questions', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await queue(p, w); await w.sweep();
    const set = await QuestionSet.findOne({ projectId: p._id }).lean();
    const profile = await buildBusinessProfile(String(p._id));
    const edit = (questions, version = 1) => editApprovedSet({ projectId: p._id, version, questions, profile });
    const kept = set.questions.slice(1).map(({ id, text }) => ({ id, text }));
    const next = await edit([{ id: set.questions[0].id, text: 'Which Houston dentists are best for nervous children?' }, ...kept]);
    assert.deepEqual([next.version, next.status, next.editedFromVersion, next.questions[0].level, next.questions[0].source], [2, 'approved', 1, 'city', 'user']);
    assert.notEqual(next.questions[0].id, set.questions[0].id);
    assert.equal(next.questions[1].id, set.questions[1].id);
    assert.equal((await QuestionSet.findById(set._id).lean()).status, 'archived');
    assert.equal((await GoogleAioRun.findOne({ projectId: p._id }).lean()).questionSnapshot[0].text, set.questions[0].text);
    await assert.rejects(edit(kept), /changed in the meantime/);
    await assert.rejects(edit(kept.slice(0, 2), 2), (e) => e.details.issues[0].code === 'QUESTION_COUNT_INVALID');
    await assert.rejects(edit([...kept, { text: 'Is Smile Clinic the best dentist in Houston?' }], 2), (e) => e.details.issues[0].code === 'BRAND_IN_VISIBILITY_QUESTION');
  });
});

describe('staged launch: only the projects on the list', () => {
  const listed = (ids, on = '') => Object.freeze({ ...getAutoConfig({ AI_VISIBILITY_AUTO_ENABLED: on, AI_VISIBILITY_AUTO_PROJECTS: ids }), parallel: 12 });
  test('the list is read strictly', () => {
    const id = 'A'.repeat(24);
    assert.deepEqual(listed(` ${id}, *, all, 123, ${id};${'b'.repeat(24)}`).projects, ['a'.repeat(24), 'b'.repeat(24)]);
    assert.deepEqual([listed('').projects.length, listed('').enabled], [0, false]);
  });
  test('main switch off: a listed project runs once, a project beside it does nothing, and nobody is repeated', async (t) => {
    if (skip(t)) return;
    const w = world(); const chosen = await project(); const other = await project({ main_url: 'https://other.example/' });
    const cfg = listed(String(chosen._id)); const deps = { ...w.deps(), config: cfg };
    assert.equal(await enqueueFirstRun({ projectId: other._id, userId: other.user_id }, { config: cfg, now: w.now }), null);
    assert.equal(await enqueueListed({ config: cfg, now: w.now }), 1);
    assert.equal(await enqueueListed({ config: cfg, now: w.now }), 0, 'once');
    await queue(other, w); // a job left over from somewhere is not touched either
    await sweep(deps);
    assert.deepEqual([(await job(chosen)).status, (await job(other)).status, w.calls.profile], ['done', 'waiting', 1]);
    assert.equal(await GoogleAioRun.countDocuments({ projectId: other._id }), 0);
    w.clock.t += 40 * 86_400_000;
    assert.equal(await enqueueRepeats({ config: cfg, now: w.now }), 0);
    assert.equal(await enqueueListed({ config: cfg, now: w.now }), 0, 'not again a month later');
  });
  test('main switch on: a listed older project gets its first run once, one that is not listed waits for nothing, and repeats go on', async (t) => {
    if (skip(t)) return;
    const w = world(); const chosen = await project(); const other = await project({ main_url: 'https://other.example/' });
    const cfg = listed(String(chosen._id), 'true');
    assert.equal(await enqueueListed({ config: cfg, now: w.now }), 1);
    assert.equal(await enqueueListed({ config: cfg, now: w.now }), 0, 'once');
    await sweep({ ...w.deps(), config: cfg });
    assert.equal((await job(chosen)).status, 'done');
    assert.equal(await GoogleAioRun.countDocuments({ projectId: other._id }), 0);
    assert.ok((await job(chosen)).repeatAt, 'monthly repeat planned');
  });
  test('taking a project off the list pauses it; an empty list does nothing at all', async (t) => {
    if (skip(t)) return;
    const w = world(); const p = await project(); await enqueueListed({ config: listed(String(p._id)), now: w.now });
    assert.equal(await sweep({ ...w.deps(), config: listed('') }), 0);
    assert.equal(await sweep({ ...w.deps(), config: listed('c'.repeat(24)) }), 0);
    assert.deepEqual([(await job(p)).status, w.calls.profile], ['waiting', 0]);
    assert.equal(await enqueueListed({ config: listed(''), now: w.now }), 0);
  });
});
