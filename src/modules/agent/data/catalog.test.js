import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { CATALOG, EXCLUDED_COLLECTIONS, ASK_ME_COLLECTIONS, ASK_ME_FIELDS, buildCatalog, MODULES } from './catalog/index.js';
import { defineDataset, f } from './catalog/define.js';
import { buildQuery, buildSummary, condition, escapeRegex, OPS } from './queryBuilder.js';

const P = new mongoose.Types.ObjectId().toHexString();
const ds = (name) => CATALOG.get(name);

test('catalog: no EXCLUDED or ASK-ME collection, no ASK-ME field, no field exposes the project id', () => {
  assert.ok(CATALOG.size >= 40);
  for (const d of CATALOG.values()) {
    assert.ok(!EXCLUDED_COLLECTIONS.includes(d.collection), `${d.name} reads excluded ${d.collection}`);
    assert.ok(!ASK_ME_COLLECTIONS.includes(d.collection), `${d.name} reads ask-me ${d.collection}`);
    for (const fd of Object.values(d.fields)) {
      assert.notEqual(fd.path, d.projectField, `${d.name} exposes the project field`);
      assert.ok(!/(^|\.)(user_?id|password|token|secret|credential|email|phone)(\.|$)/i.test(fd.path), `${d.name} exposes ${fd.path}`);
      for (const banned of ASK_ME_FIELDS[d.collection] || []) assert.ok(fd.path !== banned && !fd.path.startsWith(`${banned}.`), `${d.name} exposes ask-me ${fd.path}`);
    }
    assert.ok(MODULES.includes(d.module));
  }
});

test('catalog: refuses to load an excluded / ask-me collection or an ask-me field', () => {
  const base = { module: 'x', page: 'x', description: 'x'.repeat(50), projectField: 'projectId', maxRows: 5 };
  assert.throws(() => buildCatalog([defineDataset({ ...base, name: 'bad_leads', collection: 'leads', fields: { aa: f('a', 'string', 'a') } })]), /ASK-ME collection/);
  assert.throws(() => buildCatalog([defineDataset({ ...base, name: 'bad_users', collection: 'users', fields: { aa: f('a', 'string', 'a') } })]), /EXCLUDED collection/);
  assert.throws(() => buildCatalog([defineDataset({ ...base, name: 'bad_reviews', collection: 'business_profile_reviews', fields: { tt: f('comment', 'string', 'text') } })]), /ASK-ME field/);
  assert.throws(() => defineDataset({ ...base, name: 'bad_path', collection: 'x', fields: { aa: f('$where', 'string', 'a') } }), /invalid path/);
  assert.throws(() => defineDataset({ ...base, name: 'bad_scope', collection: 'x', fields: { aa: f('projectId', 'string', 'a') } }), /project id/);
});

test('every dataset: the project scope is the FIRST stage (ObjectId), only catalog paths are projected, count uses the same scope', () => {
  for (const d of CATALOG.values()) {
    const q = buildQuery(d, P, {});
    assert.deepEqual(Object.keys(q.pipeline[0]), ['$match'], d.name);
    assert.deepEqual(Object.keys(q.pipeline[0].$match), [d.projectField], d.name);
    assert.ok(q.pipeline[0].$match[d.projectField] instanceof mongoose.Types.ObjectId, d.name);
    assert.equal(String(q.pipeline[0].$match[d.projectField]), P);
    assert.deepEqual(q.countPipeline[0], q.pipeline[0]);
    const project = q.pipeline[q.pipeline.length - 1].$project;
    assert.equal(project._id, 0, d.name);
    for (const [k, v] of Object.entries(project)) if (k !== '_id') assert.equal(v, `$${d.fields[k].path}`, `${d.name}.${k}`);
    const s = buildSummary(d, P, {});
    assert.deepEqual(s.pipeline[0], q.pipeline[0]);
  }
});

test('user filters are a later stage and cannot widen the scope; crafted fields / ops / values are refused', () => {
  const d = ds('seo_issues');
  const q = buildQuery(d, P, { filters: [{ field: 'severity', op: 'eq', value: 'high' }] });
  const userStage = q.pipeline.find((st, i) => i > 0 && st.$match?.$and);
  assert.deepEqual(userStage.$match.$and, [{ severity: { $eq: 'high' } }]);
  for (const [filter, code] of [
    [{ field: 'projectId', op: 'eq', value: P }, 'UNKNOWN_FIELD'],
    [{ field: '_id', op: 'exists', value: true }, 'UNKNOWN_FIELD'],
    [{ field: 'dedup_key', op: 'eq', value: 'x' }, 'UNKNOWN_FIELD'],
    [{ field: 'severity', op: 'where', value: 'x' }, 'INVALID_FILTER'],
    [{ field: 'severity', op: 'regex', value: '.*' }, 'INVALID_FILTER'],
    [{ field: 'severity', op: 'eq', value: { $ne: null } }, 'INVALID_FILTER'],
    [{ field: 'severity', op: 'in', value: [{ $gt: '' }] }, 'INVALID_FILTER'],
    [{ field: 'severity', op: 'gt', value: null }, 'INVALID_FILTER'],
    [{ field: 'message', op: 'eq', value: 'x' }, 'INVALID_FILTER'], // text field with filter:false
    [{ field: 'severity', op: 'contains', value: 'x'.repeat(101) }, 'INVALID_FILTER'],
  ]) assert.throws(() => condition(d, filter), (e) => e.code === code, JSON.stringify(filter));
  assert.throws(() => buildQuery(d, P, { sort: [{ field: 'dedup_key', dir: 'asc' }] }), (e) => e.code === 'UNKNOWN_FIELD');
  assert.throws(() => buildQuery(d, P, { fields: ['projectId'] }), (e) => e.code === 'UNKNOWN_FIELD');
  assert.throws(() => buildSummary(d, P, { metrics: [{ op: 'avg', field: 'severity' }] }), (e) => e.code === 'INVALID_FILTER');
  assert.throws(() => buildSummary(d, P, { groupBy: ['a', 'b', 'c'] }), (e) => e.code === 'INVALID_FILTER');
  assert.throws(() => buildSummary(d, P, { sort: [{ field: 'projectId', dir: 'asc' }] }), (e) => e.code === 'INVALID_FILTER');
  assert.deepEqual(OPS, ['eq', 'ne', 'in', 'nin', 'gt', 'gte', 'lt', 'lte', 'between', 'contains', 'exists']);
});

test('contains is an escaped, case-insensitive literal; dates and limits are validated', () => {
  const d = ds('page_seo');
  const c = condition(d, { field: 'url', op: 'contains', value: 'a.b*(c)|$[x]\\' });
  assert.equal(c.url.$options, 'i');
  const re = new RegExp(c.url.$regex, 'i');
  assert.ok(re.test('https://site/A.B*(C)|$[X]\\'));
  assert.ok(!re.test('https://site/aXb'));
  assert.equal(escapeRegex('.*'), '\\.\\*');
  const h = ds('audit_history');
  const between = condition(h, { field: 'completed_at', op: 'between', value: ['2026-11-01', '2026-11-30T23:59:59Z'] });
  assert.ok(between.completedAt.$gte instanceof Date);
  assert.throws(() => condition(h, { field: 'completed_at', op: 'gt', value: 'last week' }), (e) => e.code === 'INVALID_FILTER');
  assert.equal(buildQuery(h, P, { limit: 1000 }).limit, h.maxRows);
  assert.throws(() => buildQuery(h, P, { offset: 20_000 }), (e) => e.code === 'INVALID_FILTER');
  assert.throws(() => buildQuery(h, P, { filters: Array.from({ length: 21 }, () => ({ field: 'seo_score', op: 'gt', value: 1 })) }), (e) => e.code === 'INVALID_FILTER');
});

test('no pipeline built from input has a $where / $function / $expr / $accumulator KEY (operator-like input stays a literal value)', () => {
  const forbidden = new Set(['$where', '$function', '$accumulator', '$expr']);
  const keys = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((n) => keys(n, out));
    else if (node && typeof node === 'object' && !(node instanceof Date) && !(node instanceof mongoose.Types.ObjectId)) for (const [k, v] of Object.entries(node)) { out.push(k); keys(v, out); }
    return out;
  };
  for (const d of CATALOG.values()) {
    const firstString = Object.entries(d.fields).find(([, fd]) => fd.type === 'string' && fd.filter)?.[0];
    const input = firstString ? { filters: [{ field: firstString, op: 'contains', value: '$where' }, { field: firstString, op: 'in', value: ['$expr', 'x'] }, { field: firstString, op: 'eq', value: '$function' }] } : {};
    const q = buildQuery(d, P, input);
    assert.ok(!keys(q.pipeline).some((k) => forbidden.has(k)), d.name);
    if (firstString) {
      const stage = q.pipeline.find((st) => st.$match?.$and).$match.$and;
      assert.equal(stage[2][d.fields[firstString].path].$eq, '$function'); // a plain string, compared literally
      assert.equal(stage[0][d.fields[firstString].path].$regex, '\\$where');
    }
  }
});
