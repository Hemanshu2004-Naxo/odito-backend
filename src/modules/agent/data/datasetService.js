/**
 * Runs catalog queries against MongoDB. Every database call has maxTimeMS (AGENT_DATA_MAX_TIME_MS, default 5000) and
 * starts with the project scope from the server context (queryBuilder.baseStages). Read only: aggregate / findOne.
 */
import mongoose from 'mongoose';
import { refusal } from '../tools/refusal.js';
import { buildQuery, buildSummary, baseStages, toPlain } from './queryBuilder.js';
import { CATALOG, getDataset, datasetsInModule } from './catalog/index.js';

const int = (raw, fallback, min, max) => { const n = Number.parseInt(raw, 10); return Number.isInteger(n) && n >= min && n <= max ? n : fallback; };
export const dataConfig = (env = process.env) => ({ maxTimeMS: int(env.AGENT_DATA_MAX_TIME_MS, 5000, 100, 30_000) });

const isTimeout = (e) => e?.code === 50 || e?.codeName === 'MaxTimeMSExpired' || /exceeded time limit|operation exceeded/i.test(String(e?.message || ''));
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function createDatasetService({ getDb = () => mongoose.connection.db, config = dataConfig() } = {}) {
  const opts = () => ({ maxTimeMS: config.maxTimeMS, allowDiskUse: false });
  const col = (ds) => getDb().collection(ds.collection);
  const agg = async (ds, pipeline) => {
    try { return await col(ds).aggregate(pipeline, opts()).toArray(); } catch (e) {
      if (isTimeout(e)) throw refusal('QUERY_TIMEOUT', undefined, { retryable: true });
      throw e;
    }
  };

  /** The stored value of the run field to filter on: latest, a given id, or undefined for 'all' / non-run datasets. */
  async function resolveRun(ds, projectId, run) {
    if (!ds.run) return { value: undefined, id: null };
    if (run === 'all') return { value: undefined, id: 'all' };
    const scope = { [ds.projectField]: new mongoose.Types.ObjectId(String(projectId)) };
    let doc;
    if (run === undefined || run === null || run === 'latest') {
      doc = await col(ds).findOne({ ...scope, [ds.run.field]: { $exists: true, $ne: null } }, { sort: { [ds.run.orderBy]: -1, _id: -1 }, projection: { [ds.run.field]: 1 }, maxTimeMS: config.maxTimeMS });
      if (!doc) return { value: undefined, id: null, empty: true };
    } else {
      if (typeof run !== 'string' || !RUN_ID.test(run)) throw refusal('UNKNOWN_RUN', undefined, { field: 'run' });
      const candidates = [run, ...(/^[0-9a-f]{24}$/i.test(run) ? [new mongoose.Types.ObjectId(run)] : [])];
      doc = await col(ds).findOne({ ...scope, [ds.run.field]: { $in: candidates } }, { projection: { [ds.run.field]: 1 }, maxTimeMS: config.maxTimeMS });
      if (!doc) throw refusal('UNKNOWN_RUN', undefined, { field: 'run' });
    }
    const value = ds.run.field.split('.').reduce((a, k) => a?.[k], doc);
    return { value, id: String(value) };
  }

  /** { latest, rows } for the dataset in its default (latest-run) scope; latest from dateField or freshnessFrom. */
  async function freshness(ds, projectId, runValue) {
    const base = baseStages(ds, projectId, { runValue });
    const dateFd = ds.dateField ? ds.fields[ds.dateField] : null;
    const [g] = await agg(ds, [...base, { $group: { _id: null, rows: { $sum: 1 }, ...(dateFd ? { latest: { $max: `$${dateFd.path}` } } : {}) } }]);
    let latest = g?.latest ?? null;
    if (!dateFd && ds.freshnessFrom && g?.rows) {
      const ff = ds.freshnessFrom;
      const d = await getDb().collection(ff.collection).findOne({ [ff.projectField]: new mongoose.Types.ObjectId(String(projectId)), [ff.path]: { $ne: null } }, { sort: { [ff.path]: -1 }, projection: { [ff.path]: 1 }, maxTimeMS: config.maxTimeMS });
      latest = d?.[ff.path] ?? null;
    }
    return { rows: g?.rows || 0, latest: toPlain(latest), source: dateFd ? ds.dateField : ds.freshnessFrom ? `${ds.freshnessFrom.collection}.${ds.freshnessFrom.path}` : null };
  }

  /** Up to `n` most recent runs of a run dataset: [{ run, latest, rows }]. */
  async function recentRuns(ds, projectId, n = 5) {
    if (!ds.run) return [];
    const base = baseStages(ds, projectId).slice(0, 1);
    const rows = await agg(ds, [...base, { $group: { _id: `$${ds.run.field}`, latest: { $max: `$${ds.run.orderBy}` }, rows: { $sum: 1 } } }, { $sort: { latest: -1 } }, { $limit: n }]);
    return rows.filter((r) => r._id != null).map((r) => ({ run: String(r._id), latest: toPlain(r.latest), docs: r.rows }));
  }

  const describe = (ds, { withFields = true } = {}) => ({
    dataset: ds.name, module: ds.module, page: ds.page, description: ds.description,
    ...(withFields ? { fields: Object.fromEntries(Object.entries(ds.fields).map(([k, fd]) => [k, `${fd.type}${fd.filter ? '' : ' (no filter)'}${fd.sort ? '' : ' (no sort)'} — ${fd.desc}`])) } : {}),
    per_run: !!ds.run, max_rows: ds.maxRows,
  });

  async function listDatasets(projectId, { module } = {}) {
    const list = datasetsInModule(module);
    const out = [];
    const withData = await Promise.all(list.map(async (ds) => {
      const run = await resolveRun(ds, projectId);
      const fr = run.empty ? { rows: 0, latest: null } : await freshness(ds, projectId, run.value);
      return { ds, run, fr };
    }));
    for (const { ds, run, fr } of withData) {
      if (!fr.rows) continue;
      out.push({ ...describe(ds), rows: fr.rows, latest_data: fr.latest, ...(ds.run ? { latest_run: run.id } : {}), ...(module && ds.run ? { recent_runs: await recentRuns(ds, projectId) } : {}) });
    }
    const empty = withData.filter((x) => !x.fr.rows).map((x) => x.ds.name);
    return { datasets: out, without_data: empty };
  }

  async function queryDataset(projectId, input) {
    const ds = getDataset(input.dataset);
    if (!ds) throw refusal('UNKNOWN_DATASET', undefined, { field: 'dataset' });
    const run = await resolveRun(ds, projectId, input.run);
    const q = buildQuery(ds, projectId, input, { runValue: run.value });
    if (run.empty) return { ds, rows: [], total: 0, run: null, freshness: { rows: 0, latest: null }, fields: q.fields };
    const [rows, count, fr] = await Promise.all([agg(ds, q.pipeline), agg(ds, q.countPipeline), freshness(ds, projectId, run.value)]);
    return { ds, rows: rows.map((r) => toPlain(r)), total: count[0]?.n || 0, run: run.id, freshness: fr, fields: q.fields, offset: q.offset };
  }

  async function summarizeDataset(projectId, input) {
    const ds = getDataset(input.dataset);
    if (!ds) throw refusal('UNKNOWN_DATASET', undefined, { field: 'dataset' });
    const run = await resolveRun(ds, projectId, input.run);
    const s = buildSummary(ds, projectId, input, { runValue: run.value });
    if (run.empty) return { ds, groups: [], more: false, run: null, freshness: { rows: 0, latest: null }, groupBy: s.groupBy, metrics: s.metrics };
    const [rows, fr] = await Promise.all([agg(ds, s.pipeline), freshness(ds, projectId, run.value)]);
    return { ds, groups: rows.slice(0, s.limit).map((r) => toPlain(r)), more: rows.length > s.limit, run: run.id, freshness: fr, groupBy: s.groupBy, metrics: s.metrics };
  }

  return Object.freeze({ listDatasets, queryDataset, summarizeDataset, resolveRun, freshness, recentRuns, catalog: CATALOG });
}

let shared = null;
export const getDatasetService = () => { if (!shared) shared = createDatasetService(); return shared; };

export default { createDatasetService, getDatasetService, dataConfig };
