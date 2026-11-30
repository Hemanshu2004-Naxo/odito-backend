/**
 * Dataset catalog definitions. A dataset is a SAFE, read-only view of one per-project collection: the agent can only
 * name datasets and catalog fields; the server builds every query from this catalog and always scopes it to the
 * run's project first.
 *
 *   name          snake_case dataset name (what the agent passes)
 *   module        group shown by list_datasets (site_audit, performance, accessibility, ai_search, rankings,
 *                 organic_keywords, backlinks, overview, competitors, search_console, analytics, business_profile,
 *                 ai_visibility, social, google_ads, work)
 *   page          the Odito page that shows the same data
 *   description   written for Claude: what it answers, units, freshness
 *   collection    MongoDB collection (must not be in EXCLUDED / ASK_ME lists)
 *   projectField  path holding the project's ObjectId; forced as the FIRST $match of every pipeline
 *   baseFilter    optional fixed path-level filter (server-side only, e.g. not deleted)
 *   unwind        optional array path; each element becomes a row (fields may then point inside it)
 *   run           optional { field, orderBy }: per-crawl/scan data; default = the newest run (value of `field` on the
 *                 newest document by `orderBy`); the agent may pass an older run id or 'all'
 *   dateField     catalog field used for freshness (latest value)
 *   freshnessFrom optional { collection, projectField, path } when the dataset has no date of its own
 *   fields        { name: { path, type, desc, filter, sort, text, compute } }
 *                   type   string | number | date | boolean | array | object
 *                   text   site / third-party text: wrapped as untrusted before the model sees it
 *                   compute server-side aggregation expression (never from input), e.g. { $size: ... }
 *   defaultSort   [{ field, dir: 'asc' | 'desc' }]
 *   maxRows       1-100
 */
export const FIELD_TYPES = Object.freeze(['string', 'number', 'date', 'boolean', 'array', 'object']);
const NAME = /^[a-z][a-z0-9_]{1,47}$/;

/** Field shorthand: f('path', 'number', 'What it is', { text, filter, sort, compute }). */
export function f(path, type, desc, opts = {}) {
  const scalar = !['object'].includes(type);
  return {
    path, type, desc,
    filter: opts.filter ?? scalar,
    sort: opts.sort ?? ['number', 'date', 'string', 'boolean'].includes(type),
    text: opts.text === true,
    ...(opts.compute ? { compute: opts.compute } : {}),
  };
}

export class DatasetDefinitionError extends Error {
  constructor(name, message) { super(`Dataset "${name}": ${message}`); this.name = 'DatasetDefinitionError'; }
}

/** Validates a dataset at startup (a malformed dataset fails loudly, not at query time) and freezes it. */
export function defineDataset(def) {
  const n = def?.name || '(unnamed)';
  const fail = (m) => { throw new DatasetDefinitionError(n, m); };
  if (!NAME.test(def.name || '')) fail('name must be snake_case');
  for (const k of ['module', 'page', 'description', 'collection', 'projectField']) if (typeof def[k] !== 'string' || !def[k]) fail(`${k} is required`);
  if (def.description.length < 40 || def.description.length > 700) fail('description must be 40-700 characters');
  if (!def.fields || !Object.keys(def.fields).length) fail('fields are required');
  for (const [name, fd] of Object.entries(def.fields)) {
    if (!NAME.test(name)) fail(`field ${name} must be snake_case`);
    if (!FIELD_TYPES.includes(fd.type)) fail(`field ${name} has an unknown type`);
    if (typeof fd.path !== 'string' || !fd.path || fd.path.startsWith('$') || fd.path.includes('$')) fail(`field ${name} has an invalid path`);
    if (fd.path === def.projectField) fail(`field ${name} exposes the project id`);
  }
  for (const s of def.defaultSort || []) if (!def.fields[s.field]?.sort) fail(`defaultSort field ${s.field} is not sortable`);
  if (def.dateField && !def.fields[def.dateField]) fail('dateField must be a catalog field');
  if (!Number.isInteger(def.maxRows) || def.maxRows < 1 || def.maxRows > 100) fail('maxRows must be 1-100');
  if (def.run && (typeof def.run.field !== 'string' || typeof def.run.orderBy !== 'string')) fail('run needs field and orderBy');
  const fields = Object.freeze(Object.fromEntries(Object.entries(def.fields).map(([k, v]) => [k, Object.freeze({ ...v })])));
  return Object.freeze({ baseFilter: null, unwind: null, run: null, dateField: null, freshnessFrom: null, defaultSort: [], ...def, fields });
}
