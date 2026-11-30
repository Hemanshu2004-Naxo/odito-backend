/**
 * Builds aggregation pipelines for the dataset tools from the CATALOG ONLY. Pure: no database access.
 *
 * Safety rules (enforced here, tested in data/*.test.js):
 *   - the project filter is the FIRST stage of every pipeline and is built from the server context, never input;
 *     user filters are a separate, later $match, so they can only narrow it
 *   - only catalog field names are accepted; they are mapped to catalog paths (input never becomes a path or key)
 *   - only the listed operators exist; values must be plain literals of the field's type (no objects, so no operator
 *     injection, no $where / $function / $expr); `contains` is an escaped literal, case-insensitive, max 100 chars
 *   - limits: <= 100 rows (or the dataset's maxRows), <= 50 groups, <= 20 filters, offset <= 10000
 */
import mongoose from 'mongoose';
import { refusal } from '../tools/refusal.js';

export const OPS = Object.freeze(['eq', 'ne', 'in', 'nin', 'gt', 'gte', 'lt', 'lte', 'between', 'contains', 'exists']);
export const METRIC_OPS = Object.freeze(['count', 'sum', 'avg', 'min', 'max']);
export const LIMITS = Object.freeze({ maxRows: 100, maxGroups: 50, maxFilters: 20, maxSort: 3, maxOffset: 10_000, maxInValues: 50, maxContains: 100, maxString: 200 });
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Escapes every regex metacharacter so `contains` matches the literal text only. */
export const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\\-/]/g, '\\$&');

const bad = (message, field = null) => refusal('INVALID_FILTER', message.slice(0, 200), { field });

export function fieldDef(ds, name, purpose = 'use') {
  const fd = typeof name === 'string' && Object.prototype.hasOwnProperty.call(ds.fields, name) ? ds.fields[name] : null;
  if (!fd) throw refusal('UNKNOWN_FIELD', `"${String(name).slice(0, 48)}" is not a field of ${ds.name}. Fields: ${Object.keys(ds.fields).join(', ')}`.slice(0, 400), { field: String(name).slice(0, 48) });
  if (purpose === 'filter' && !fd.filter) throw bad(`${name} cannot be filtered`, name);
  if (purpose === 'sort' && !fd.sort) throw bad(`${name} cannot be sorted`, name);
  return fd;
}

/** One literal of the field's type. Arrays of strings take a string/number element. */
export function literal(fd, value, name) {
  if (value === null) return null;
  const t = fd.type === 'array' ? 'element' : fd.type;
  if (t === 'number') { if (typeof value === 'number' && Number.isFinite(value)) return value; throw bad(`${name} needs a number`, name); }
  if (t === 'boolean') { if (typeof value === 'boolean') return value; throw bad(`${name} needs true or false`, name); }
  if (t === 'date') {
    if (typeof value === 'string' && ISO_DATE.test(value)) { const d = new Date(value); if (!Number.isNaN(d.getTime())) return d; }
    throw bad(`${name} needs an ISO date like 2026-11-01`, name);
  }
  if (t === 'string') { if (typeof value === 'string' && value.length <= LIMITS.maxString) return value; throw bad(`${name} needs text (max ${LIMITS.maxString} characters)`, name); }
  if (t === 'element') { if ((typeof value === 'string' && value.length <= LIMITS.maxString) || (typeof value === 'number' && Number.isFinite(value))) return value; throw bad(`${name} needs a text or number value`, name); }
  throw bad(`${name} cannot be compared`, name);
}

/** One validated filter -> a path-level condition object. */
export function condition(ds, filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw bad('each filter must be { field, op, value }');
  const { field, op, value } = filter;
  const fd = fieldDef(ds, field, 'filter');
  if (!OPS.includes(op)) throw bad(`op must be one of ${OPS.join(', ')}`, field);
  const p = fd.path;
  switch (op) {
    case 'eq': return { [p]: { $eq: literal(fd, value, field) } };
    case 'ne': return { [p]: { $ne: literal(fd, value, field) } };
    case 'in': case 'nin': {
      if (!Array.isArray(value) || !value.length || value.length > LIMITS.maxInValues) throw bad(`${op} needs a list of 1-${LIMITS.maxInValues} values`, field);
      return { [p]: { [op === 'in' ? '$in' : '$nin']: value.map((v) => literal(fd, v, field)) } };
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {
      if (!['number', 'date', 'string'].includes(fd.type)) throw bad(`${op} works on numbers, dates and text only`, field);
      if (value === null) throw bad(`${op} needs a value`, field);
      return { [p]: { [`$${op}`]: literal(fd, value, field) } };
    }
    case 'between': {
      if (!['number', 'date', 'string'].includes(fd.type)) throw bad('between works on numbers, dates and text only', field);
      if (!Array.isArray(value) || value.length !== 2 || value.includes(null)) throw bad('between needs [from, to]', field);
      return { [p]: { $gte: literal(fd, value[0], field), $lte: literal(fd, value[1], field) } };
    }
    case 'contains': {
      if (!['string', 'array'].includes(fd.type)) throw bad('contains works on text only', field);
      if (typeof value !== 'string' || !value.length || value.length > LIMITS.maxContains) throw bad(`contains needs text of 1-${LIMITS.maxContains} characters`, field);
      return { [p]: { $regex: escapeRegex(value), $options: 'i' } };
    }
    case 'exists': {
      if (typeof value !== 'boolean') throw bad('exists needs true or false', field);
      return value ? { [p]: { $exists: true, $ne: null } } : { [p]: { $eq: null } };
    }
    default: throw bad('unknown op', field);
  }
}

export function userMatch(ds, filters = []) {
  if (!Array.isArray(filters)) throw bad('filters must be a list');
  if (filters.length > LIMITS.maxFilters) throw bad(`at most ${LIMITS.maxFilters} filters`);
  return filters.map((f) => condition(ds, f));
}

export function sortSpec(ds, sort) {
  const list = Array.isArray(sort) && sort.length ? sort : ds.defaultSort;
  if (list.length > LIMITS.maxSort) throw bad(`at most ${LIMITS.maxSort} sort fields`);
  const spec = {};
  for (const s of list) {
    const dir = s?.dir === 'asc' ? 1 : s?.dir === 'desc' ? -1 : null;
    if (dir === null) throw bad('sort dir must be asc or desc', s?.field);
    spec[fieldDef(ds, s.field, 'sort').path] = dir;
  }
  return spec;
}

const toObjectId = (id) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id)));

/**
 * The stages every pipeline starts with: the project scope (FIRST, from the server context), the dataset's fixed
 * filter and run, then the unwind and the server-side computed fields.
 */
export function baseStages(ds, projectId, { runValue } = {}) {
  if (!projectId) throw new Error('projectId is required');
  const scope = { [ds.projectField]: toObjectId(projectId) };
  const fixed = { ...(ds.baseFilter || {}) };
  if (ds.run && runValue !== undefined) fixed[ds.run.field] = runValue;
  const stages = [{ $match: scope }];
  if (Object.keys(fixed).length) stages.push({ $match: fixed });
  if (ds.unwind) stages.push({ $unwind: `$${ds.unwind}` });
  const computed = Object.values(ds.fields).filter((fd) => fd.compute);
  if (computed.length) stages.push({ $addFields: Object.fromEntries(computed.map((fd) => [fd.path, fd.compute])) });
  return stages;
}

export function selectFields(ds, fields) {
  if (fields === undefined || fields === null || (Array.isArray(fields) && !fields.length)) return Object.keys(ds.fields);
  if (!Array.isArray(fields) || fields.length > 40) throw bad('fields must be a list of field names');
  return [...new Set(fields.map((n) => { fieldDef(ds, n); return n; }))];
}

/** { pipeline, countPipeline, limit, offset, fields } for query_dataset. */
export function buildQuery(ds, projectId, input = {}, { runValue } = {}) {
  const fields = selectFields(ds, input.fields);
  const limit = Math.min(Number.isInteger(input.limit) ? input.limit : 20, ds.maxRows, LIMITS.maxRows);
  if (limit < 1) throw bad('limit must be at least 1');
  const offset = Number.isInteger(input.offset) ? input.offset : 0;
  if (offset < 0 || offset > LIMITS.maxOffset) throw bad(`offset must be 0-${LIMITS.maxOffset}`);
  const base = baseStages(ds, projectId, { runValue });
  const match = userMatch(ds, input.filters || []);
  const filtered = match.length ? [...base, { $match: { $and: match } }] : base;
  const sort = sortSpec(ds, input.sort);
  const project = { _id: 0, ...Object.fromEntries(fields.map((n) => [n, `$${ds.fields[n].path}`])) };
  return {
    fields,
    limit,
    offset,
    pipeline: [...filtered, ...(Object.keys(sort).length ? [{ $sort: { ...sort, _id: 1 } }] : []), { $skip: offset }, { $limit: limit }, { $project: project }],
    countPipeline: [...filtered, { $count: 'n' }],
  };
}

/** Pipeline for summarize_dataset: group by 0-2 fields, 1-5 metrics. Output names: count, <op>_<field>. */
export function buildSummary(ds, projectId, input = {}, { runValue } = {}) {
  const groupBy = input.groupBy || [];
  if (!Array.isArray(groupBy) || groupBy.length > 2) throw bad('groupBy takes 0-2 fields');
  for (const g of groupBy) {
    const fd = fieldDef(ds, g, 'filter');
    if (fd.type === 'object') throw bad(`${g} cannot be grouped`, g);
  }
  const metrics = Array.isArray(input.metrics) && input.metrics.length ? input.metrics : [{ op: 'count' }];
  if (metrics.length > 5) throw bad('at most 5 metrics');
  const acc = {}; const names = [];
  for (const m of metrics) {
    if (!METRIC_OPS.includes(m?.op)) throw bad(`metric op must be one of ${METRIC_OPS.join(', ')}`);
    if (m.op === 'count') { acc.count = { $sum: 1 }; names.push('count'); continue; }
    const fd = fieldDef(ds, m.field);
    if (fd.type !== 'number' && !(fd.type === 'date' && ['min', 'max'].includes(m.op))) throw bad(`${m.op} needs a number field${['min', 'max'].includes(m.op) ? ' or a date' : ''}`, m.field);
    const out = `${m.op}_${m.field}`;
    acc[out] = { [`$${m.op}`]: `$${fd.path}` };
    names.push(out);
  }
  const limit = Math.min(Number.isInteger(input.limit) ? input.limit : 20, LIMITS.maxGroups);
  if (limit < 1) throw bad('limit must be at least 1');
  const base = baseStages(ds, projectId, { runValue });
  const match = userMatch(ds, input.filters || []);
  const filtered = match.length ? [...base, { $match: { $and: match } }] : base;
  const groupId = groupBy.length ? Object.fromEntries(groupBy.map((g) => [g, `$${ds.fields[g].path}`])) : null;
  const sortable = new Set([...names, ...groupBy]);
  const sort = {};
  const requested = Array.isArray(input.sort) && input.sort.length ? input.sort : [{ field: names[0], dir: 'desc' }];
  if (requested.length > LIMITS.maxSort) throw bad(`at most ${LIMITS.maxSort} sort fields`);
  for (const s of requested) {
    if (!sortable.has(s?.field)) throw bad(`sort by a groupBy field or a metric (${[...sortable].join(', ')})`, typeof s?.field === 'string' ? s.field.slice(0, 48) : null);
    if (!['asc', 'desc'].includes(s.dir)) throw bad('sort dir must be asc or desc', s.field);
    sort[s.field] = s.dir === 'asc' ? 1 : -1;
  }
  const project = { _id: 0, ...Object.fromEntries(groupBy.map((g) => [g, `$_id.${g}`])), ...Object.fromEntries(names.map((n) => [n, 1])) };
  return {
    groupBy, metrics: names, limit,
    pipeline: [...filtered, { $group: { _id: groupId, ...acc } }, { $project: project }, { $sort: sort }, { $limit: limit + 1 }],
  };
}

/** Plain JSON for the model: dates -> ISO, ObjectIds -> hex, nested objects kept (depth-limited). */
export function toPlain(v, depth = 0) {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v?._bsontype === 'ObjectId' || v?._bsontype === 'ObjectID') return String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 10_000) / 10_000 : null;
  if (Array.isArray(v)) return depth > 6 ? '[…]' : v.slice(0, 50).map((x) => toPlain(x, depth + 1));
  if (typeof v === 'object') return depth > 6 ? '{…}' : Object.fromEntries(Object.entries(v).slice(0, 60).map(([k, x]) => [k, toPlain(x, depth + 1)]));
  return v;
}

export default { buildQuery, buildSummary, baseStages, condition, escapeRegex, toPlain, OPS, METRIC_OPS, LIMITS };
