import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

import WordPressFixRecord from '../../external_integration/model/WordPressFixRecord.js';
import AuthorPersonLedger from '../model/AuthorPersonLedger.js';
import { executeIssue, rollbackIssue, verifyUnits } from './executor.js';
import { unitsFor, inverseHeadingOps } from './units.js';
import { createFakeBridge } from './__fixtures__/fakeBridge.js';

/** Real MongoDB on an isolated database (the guard refuses odito_dev); the Bridge is the in-memory fake. */
before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  // the unique indexes the idempotency relies on (built asynchronously on a fresh database)
  await WordPressFixRecord.init();
  await AuthorPersonLedger.init();
});
after(async () => { await mongoose.connection.close(); });

const oid = () => new mongoose.Types.ObjectId();
const PERSON = 'https://ex.test/author/jane/';
const ARTICLE = 'https://ex.test/post/#article';
const HEADINGS = [{ block_path: [0], text: 'Intro', level: 1 }, { block_path: [2], text: 'Why', level: 3 }, { block_path: [4], text: 'How', level: 3 }];

let ctx;
beforeEach(() => {
  ctx = { connection: { siteUrl: 'https://ex.test' }, connectionId: oid(), projectId: oid(), taskId: oid() };
});

function factsFor(bridge, extra = {}) {
  return { page: { post_id: 7, url: 'https://ex.test/post/', content_hash: bridge.contentHash() }, environment: { seo_plugin: 'rank_math' }, rendered: { graph: [] }, ...extra };
}
const passed = (issue) => ({ ...issue, validation: { passed: true, problems: [] } });
const articleIssue = passed({ key: 'article_schema', rule_id: 'article_schema', status: 'auto_fix', ops: [
  { op: 'schema_evidence.update', entity: 'article', node_id: ARTICLE, match: 'id', create: false, fields: { datePublished: '2026-12-01T10:00:00+05:30' }, sources: { datePublished: 'wordpress.post.date+timezone' } },
] });
const personIssue = (key, fields) => passed({ key, rule_id: key, status: 'auto_fix', ops: [
  { op: 'schema_evidence.update', entity: 'person', node_id: PERSON, author_user_id: 1, create: false, fields, sources: Object.fromEntries(Object.keys(fields).map((k) => [k, 'odito_meta.job_title'])) },
] });
const headingIssue = passed({ key: 'heading_hierarchy_skipped', rule_id: 'heading_hierarchy_skipped', status: 'auto_fix', ops: [
  { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: 7, locator: { block_path: [2] }, text: 'Why', from: 3, to: 2 },
  { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: 7, locator: { block_path: [4] }, text: 'How', from: 3, to: 2 },
] });
const run = (bridge, issue, fp = 'fp1', facts = factsFor(bridge)) => executeIssue({ ...ctx, planFingerprint: fp, facts, issue }, { bridge });
const ledgerField = async (f) => (await AuthorPersonLedger.findOne({ connectionId: ctx.connectionId, wpUserId: 1 }).lean())?.fields?.[f];

describe('units', () => {
  test('one issue -> person per author, schema, headings; sources never sent', () => {
    const issue = { key: 'k', ops: [...articleIssue.ops, ...personIssue('x', { jobTitle: 'SEO Lead' }).ops, ...headingIssue.ops] };
    const u = unitsFor(issue);
    assert.deepEqual(u.map((x) => x.kind), ['person', 'schema', 'headings']);
    assert.equal(JSON.stringify(u).includes('sources'), false);
    assert.deepEqual(inverseHeadingOps(u[2].ops)[0], { text: 'Why', from: 2, to: 3, locator: { block_path: [2] } });
  });
});

describe('apply', () => {
  test('schema + person + headings land; record applied with per-change evidence; ledger references the record', async () => {
    const bridge = createFakeBridge({ headings: HEADINGS });
    const issue = passed({ key: 'combo', rule_id: 'combo', ops: [...articleIssue.ops, ...personIssue('x', { jobTitle: 'SEO Lead' }).ops, ...headingIssue.ops] });
    const { record, status } = await run(bridge, issue);
    assert.equal(status, 'applied');
    assert.deepEqual(record.changes.map((c) => [c.field, c.writeState, c.applied]), [['person:1:jobTitle', 'landed', true], ['schema:combo', 'landed', true], ['headings:combo', 'landed', true]]);
    assert.deepEqual(bridge.state.headings.map((x) => x.level), [1, 2, 2]);
    assert.equal(bridge.state.persons[1].fields.jobTitle, 'SEO Lead');
    assert.deepEqual((await ledgerField('jobTitle')).refs.map(String), [String(record._id)]);
  });

  test('the same approved plan never writes twice (idempotency key per task + fingerprint + issue)', async () => {
    const bridge = createFakeBridge();
    await run(bridge, articleIssue);
    const writes = bridge.state.calls.filter((c) => c.startsWith('put')).length;
    const again = await run(bridge, articleIssue);
    assert.equal(again.alreadyHandled, true);
    assert.equal(bridge.state.calls.filter((c) => c.startsWith('put')).length, writes);
  });

  test('a later write of the issue is refused -> the earlier write is rolled back; record conflict_detected', async () => {
    const bridge = createFakeBridge({ headings: HEADINGS });
    bridge.state.fail.putContentHeadings = { code: 'CONFLICT' };
    const issue = passed({ key: 'combo', rule_id: 'combo', ops: [...articleIssue.ops, ...headingIssue.ops] });
    const { record, status } = await run(bridge, issue);
    assert.equal(status, 'conflict_detected');
    assert.deepEqual(bridge.state.entries, {}, 'schema entry removed again');
    assert.deepEqual(record.rollback.restoredFields, ['schema:combo']);
    assert.equal(record.changes.find((c) => c.field === 'headings:combo').writeState, 'not_written');
  });

  test('a timeout is ambiguous: apply_uncertain, nothing repeated or undone blindly', async () => {
    const bridge = createFakeBridge({ headings: HEADINGS });
    bridge.state.fail.putContentHeadings = { code: 'TIMEOUT' };
    const issue = passed({ key: 'combo', rule_id: 'combo', ops: [...articleIssue.ops, ...headingIssue.ops] });
    const { record, status } = await run(bridge, issue);
    assert.equal(status, 'apply_uncertain');
    assert.equal(Object.keys(bridge.state.entries).length, 1, 'the landed schema write is left for reconciliation');
    assert.equal(record.changes.find((c) => c.field === 'headings:combo').writeState, 'unknown');
    assert.equal(bridge.state.calls.includes('deleteSchemaOverride'), false);
  });

  test('permission refused -> permission_denied', async () => {
    const bridge = createFakeBridge();
    bridge.state.fail.putSchemaOverride = { code: 'PERMISSION_DENIED' };
    assert.equal((await run(bridge, articleIssue)).status, 'permission_denied');
  });

  test('an issue that did not pass validation is never executed', async () => {
    const bridge = createFakeBridge();
    await assert.rejects(() => run(bridge, { ...articleIssue, validation: { passed: false } }), /did not pass validation/);
    assert.equal(bridge.state.calls.length, 0);
  });
});

describe('Person ledger per author', () => {
  test('second fix needing the same value only references it; rollback removes the field only with its last reference', async () => {
    const bridge = createFakeBridge();
    const a = await run(bridge, personIssue('author_name_bio', { name: 'Jane Smith', jobTitle: 'SEO Lead' }), 'fpA');
    const writesAfterA = bridge.state.calls.filter((c) => c === 'putPersonOverride').length;
    const b = await run(bridge, personIssue('person_schema_linked', { jobTitle: 'SEO Lead' }), 'fpB');
    assert.equal(bridge.state.calls.filter((c) => c === 'putPersonOverride').length, writesAfterA, 'no second write for the same value');
    assert.equal(b.record.changes[0].source, 'shared_person_field');
    assert.equal((await ledgerField('jobTitle')).refs.length, 2);

    const ra = await rollbackIssue({ connection: ctx.connection, recordId: a.record._id }, { bridge });
    assert.equal(ra.status, 'rolled_back');
    assert.deepEqual(ra.kept, ['person:1:jobTitle']);
    assert.equal(bridge.state.persons[1].fields.jobTitle, 'SEO Lead', 'still used by fix B');
    assert.equal(bridge.state.persons[1].fields.name, undefined, 'name had only fix A');

    await rollbackIssue({ connection: ctx.connection, recordId: b.record._id }, { bridge });
    assert.equal(bridge.state.persons[1], undefined);
    assert.equal(await ledgerField('jobTitle'), undefined);
  });

  test('a Person field changed in WordPress after Odito wrote it is not removed (conflict reported)', async () => {
    const bridge = createFakeBridge();
    const a = await run(bridge, personIssue('author_name_bio', { jobTitle: 'SEO Lead' }));
    bridge.state.persons[1].fields.jobTitle = 'CEO'; // edited elsewhere
    const r = await rollbackIssue({ connection: ctx.connection, recordId: a.record._id }, { bridge });
    assert.deepEqual(r.conflicts, ['person:1:jobTitle']);
    assert.equal(r.record.rollback.status, 'partial_conflict');
    assert.equal(bridge.state.persons[1].fields.jobTitle, 'CEO');
  });
});

describe('per-issue rollback', () => {
  test('headings: exact restore of the revision while untouched', async () => {
    const bridge = createFakeBridge({ headings: HEADINGS });
    const { record } = await run(bridge, headingIssue);
    await rollbackIssue({ connection: ctx.connection, recordId: record._id }, { bridge });
    assert.deepEqual(bridge.state.headings, HEADINGS);
    assert.equal(bridge.state.calls.includes('restoreContentHeadings'), true);
  });

  test('headings edited after the write: inverse ops undo only the levels, keeping the edit', async () => {
    const bridge = createFakeBridge({ headings: HEADINGS });
    const { record } = await run(bridge, headingIssue);
    bridge.editContent((hs) => { hs[0].text = 'Intro (edited)'; });
    const r = await rollbackIssue({ connection: ctx.connection, recordId: record._id }, { bridge });
    assert.equal(r.status, 'rolled_back');
    assert.deepEqual(bridge.state.headings.map((x) => [x.text, x.level]), [['Intro (edited)', 1], ['Why', 3], ['How', 3]]);
  });

  test('rolling back one issue leaves the other issue of the same post in place', async () => {
    const bridge = createFakeBridge({ headings: HEADINGS });
    const art = await run(bridge, articleIssue);
    await run(bridge, headingIssue);
    await rollbackIssue({ connection: ctx.connection, recordId: art.record._id }, { bridge });
    assert.deepEqual(bridge.state.entries, {});
    assert.deepEqual(bridge.state.headings.map((x) => x.level), [1, 2, 2]);
  });

  test('rollback twice is a no-op; a failed apply cannot be rolled back', async () => {
    const bridge = createFakeBridge();
    const { record } = await run(bridge, articleIssue);
    await rollbackIssue({ connection: ctx.connection, recordId: record._id }, { bridge });
    assert.equal((await rollbackIssue({ connection: ctx.connection, recordId: record._id }, { bridge })).alreadyHandled, true);
    bridge.state.fail.putSchemaOverride = { code: 'VALIDATION_FAILED' };
    const bad = await run(bridge, articleIssue, 'fp-other');
    await assert.rejects(() => rollbackIssue({ connection: ctx.connection, recordId: bad.record._id }, { bridge }), (e) => e.code === 'NOT_ROLLBACKABLE');
  });
});

describe('verifyUnits (fresh, cache-bypassing reading)', () => {
  test('verified when the page shows every value; failed with reasons otherwise', () => {
    const units = unitsFor(passed({ key: 'k', ops: [...articleIssue.ops, ...personIssue('x', { jobTitle: 'SEO Lead' }).ops, ...headingIssue.ops] }));
    const person = units.find((u) => u.kind === 'person');
    person.values = { jobTitle: 'SEO Lead' };
    person.fields = ['jobTitle'];
    const good = {
      rendered: { graph: [{ '@type': 'BlogPosting', '@id': ARTICLE, datePublished: '2026-12-01T10:00:00+05:30' }, { '@type': 'Person', '@id': PERSON, jobTitle: 'SEO Lead' }] },
      content: { headings: [{ block_path: [2], source: 'block', level: 2, text: 'Why' }, { block_path: [4], source: 'block', level: 2, text: 'How' }] },
    };
    assert.equal(verifyUnits(units, good).status, 'verified');
    const stale = JSON.parse(JSON.stringify(good));
    stale.rendered.graph[1].jobTitle = 'Old';
    stale.content.headings[1].level = 3;
    const v = verifyUnits(units, stale);
    assert.equal(v.status, 'failed');
    assert.equal(v.reasons.length, 2);
  });
});
