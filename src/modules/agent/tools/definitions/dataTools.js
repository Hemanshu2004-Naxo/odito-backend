/**
 * Dataset tools: answer questions about ANY data Odito stores for the project, through the safe dataset catalog
 * (modules/agent/data/catalog). All three are read-only and run through the registry's runTool like every tool.
 *   list_datasets      what data exists for this project (names, fields, row counts, freshness)
 *   query_dataset      rows with catalog-only filters / sort / fields, <= 100 rows, total count and freshness
 *   summarize_dataset  counts / sums / averages / min / max, grouped by 0-2 fields, <= 50 groups
 * Site text in results (titles, anchors, review-free text fields, queries…) is wrapped as untrusted data.
 */
import { getDatasetService } from '../../data/datasetService.js';
import { CATALOG, MODULES } from '../../data/catalog/index.js';
import { OPS, METRIC_OPS, LIMITS } from '../../data/queryBuilder.js';
import { wrapSiteText } from '../siteText.js';

const DATASETS = [...CATALOG.keys()];
const S = (max, extra = {}) => ({ type: 'string', maxLength: max, ...extra });
const FIELD = S(48, { pattern: '^[a-z][a-z0-9_]*$' });
const SCALAR = [S(LIMITS.maxString), { type: 'number' }, { type: 'boolean' }];
const VALUE = { anyOf: [...SCALAR, { type: 'null' }, { type: 'array', maxItems: LIMITS.maxInValues, items: { anyOf: SCALAR } }], description: 'Literal value: text, number, true/false, null, an ISO date "2026-11-01", a list for in/nin, or [from, to] for between' };
const FILTERS = {
  type: 'array', maxItems: LIMITS.maxFilters, description: 'All filters must match (AND).',
  items: { type: 'object', additionalProperties: false, required: ['field', 'op'], properties: { field: FIELD, op: { type: 'string', enum: OPS }, value: VALUE } },
};
const SORT = { type: 'array', maxItems: LIMITS.maxSort, items: { type: 'object', additionalProperties: false, required: ['field', 'dir'], properties: { field: FIELD, dir: { type: 'string', enum: ['asc', 'desc'] } } } };
const RUN = S(64, { pattern: '^[A-Za-z0-9_-]+$', description: 'Per-crawl/scan datasets only: omit (or "latest") for the newest run, "all" for every run, or a run id from list_datasets recent_runs' });
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) });

/** Wrap the dataset's text fields in rows/groups as untrusted site text. */
function wrapText(ds, container, list, names) {
  const paths = names.filter((n) => ds.fields[n]?.text).map((n) => `${container}[].${n}${ds.fields[n].type === 'array' ? '[]' : ''}`);
  return wrapSiteText({ [container]: list }, paths)[container];
}
const fresh = (r) => ({ latest_data: r.freshness?.latest ?? null, freshness_from: r.freshness?.source ?? null, ...(r.run ? { run: r.run } : {}) });

export function createDataTools({ service = null } = {}) {
  const svc = () => service || getDatasetService();

  const listDatasets = {
    name: 'list_datasets',
    description: 'Lists the Odito datasets that have data for this project: what each answers, its fields (type and meaning), how many rows, how fresh, and which Odito page shows it. Optional module narrows the list and adds the recent runs of per-crawl datasets. Call this first when you are not sure which dataset answers a question.',
    kind: 'read', risk: 'low', requires: [],
    inputSchema: obj({ module: { type: 'string', enum: MODULES } }),
    outputFields: ['datasets', 'without_data'],
    siteTextFields: [],
    maxResultChars: 30_000,
    async handler(ctx, input) {
      return svc().listDatasets(ctx.projectId, { module: input.module });
    },
  };

  const queryDataset = {
    name: 'query_dataset',
    description: `Returns rows of one Odito dataset for this project (only this project). Filters ops: ${OPS.join(', ')} (contains = case-insensitive text match). Dates are ISO strings. Choose fields to keep results small; limit <= 100 (default 20). The result has total (all matching rows), the dataset's latest data date and, for per-crawl data, the run used (the newest by default). Use summarize_dataset for counts and averages.`,
    kind: 'read', risk: 'low', requires: [],
    inputSchema: obj({
      dataset: { type: 'string', enum: DATASETS },
      filters: FILTERS,
      sort: SORT,
      fields: { type: 'array', maxItems: 40, items: FIELD },
      limit: { type: 'integer', minimum: 1, maximum: LIMITS.maxRows, default: 20 },
      offset: { type: 'integer', minimum: 0, maximum: LIMITS.maxOffset },
      run: RUN,
    }, ['dataset']),
    outputFields: ['dataset', 'rows', 'returned', 'total', 'offset', 'latest_data', 'freshness_from', 'run', 'page'],
    siteTextFields: [],
    maxResultChars: 24_000,
    async handler(ctx, input) {
      const r = await svc().queryDataset(ctx.projectId, input);
      const rows = wrapText(r.ds, 'rows', r.rows, r.fields);
      return { dataset: r.ds.name, page: r.ds.page, rows, returned: rows.length, total: r.total, offset: r.offset || 0, ...fresh(r) };
    },
  };

  const summarizeDataset = {
    name: 'summarize_dataset',
    description: `Aggregates one Odito dataset for this project: metrics (${METRIC_OPS.join(', ')}; count needs no field) grouped by 0-2 fields, with the same filters as query_dataset. Output columns are the groupBy fields plus count and <op>_<field> (e.g. avg_position). Sort by those names; limit <= 50 groups (default 20); more=true means there are more groups. Use it for totals, averages, "how many", "most common".`,
    kind: 'read', risk: 'low', requires: [],
    inputSchema: obj({
      dataset: { type: 'string', enum: DATASETS },
      filters: FILTERS,
      groupBy: { type: 'array', maxItems: 2, items: FIELD },
      metrics: { type: 'array', minItems: 1, maxItems: 5, items: obj({ op: { type: 'string', enum: METRIC_OPS }, field: FIELD }, ['op']) },
      sort: { type: 'array', maxItems: LIMITS.maxSort, items: obj({ field: S(64, { pattern: '^[a-z][a-z0-9_]*$' }), dir: { type: 'string', enum: ['asc', 'desc'] } }, ['field', 'dir']) },
      limit: { type: 'integer', minimum: 1, maximum: LIMITS.maxGroups, default: 20 },
      run: RUN,
    }, ['dataset']),
    outputFields: ['dataset', 'groups', 'returned', 'more', 'group_by', 'metrics', 'latest_data', 'freshness_from', 'run', 'page'],
    siteTextFields: [],
    maxResultChars: 16_000,
    async handler(ctx, input) {
      const r = await svc().summarizeDataset(ctx.projectId, input);
      const groups = wrapText(r.ds, 'groups', r.groups, r.groupBy);
      return { dataset: r.ds.name, page: r.ds.page, groups, returned: groups.length, more: r.more, group_by: r.groupBy, metrics: r.metrics, ...fresh(r) };
    },
  };

  return [listDatasets, queryDataset, summarizeDataset];
}

export default createDataTools;
