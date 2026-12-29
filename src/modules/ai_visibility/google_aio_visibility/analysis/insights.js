import { normalizeForMatching } from '../../shared/services/brandMatchingService.js';

/**
 * What the results page leads with, from the stored answers of ONE run: counts, never percentages.
 *   places    named / cited per place (city and country apart) and per platform
 *   companies who was named, in how many answers
 *   sites     which websites were cited, in how many answers
 * An answer that does not exist (failed, no AI Overview) is in no denominator.
 */
const SOURCES = [
  ['google', (d) => (d.status === 'succeeded' && d.aiOverview?.present === true ? { analysis: d.analysis, companies: d.companies, references: d.aiOverview.references } : null)],
  ['claude', (d) => (d.claude?.status === 'succeeded' ? { analysis: d.claude.analysis, companies: d.claude.companies, references: d.claude.references } : null)],
];
const blank = () => ({ answers: 0, scored: 0, named: 0, possible: 0, withSources: 0, cited: 0, foundNotCited: 0, noSearch: 0 });
const top = (map, n) => [...map.values()].sort((a, b) => b.answers - a.answers || a.first - b.first).slice(0, n).map(({ first, ...x }) => x); // eslint-disable-line no-unused-vars

export function buildInsights(docs, { limit = 10 } = {}) {
  const total = { google: blank(), claude: blank() };
  const places = new Map();
  const companies = new Map();
  const sites = new Map();
  let companiesKnown = false;
  let order = 0;
  const count = (map, key, base, source) => {
    if (!map.has(key)) map.set(key, { ...base, answers: 0, google: 0, claude: 0, first: order += 1 });
    const x = map.get(key);
    x.answers += 1;
    x[source] += 1;
  };
  for (const d of docs) {
    const level = d.level || null;
    if (!places.has(level)) places.set(level, { level, location: d.locationName ?? null, google: blank(), claude: blank() });
    for (const [source, read] of SOURCES) {
      const answer = read(d);
      if (!answer?.analysis) continue;
      const a = answer.analysis;
      for (const t of [total[source], places.get(level)[source]]) {
        t.answers += 1;
        if (a.mention?.status === 'possible') t.possible += 1;
        else if (a.contentStatus === 'analysed') t.scored += 1;
        if (a.mention?.mentioned === true) t.named += 1;
        if (a.searched === false) t.noSearch += 1;
        if (a.referencesStatus === 'available') t.withSources += 1;
        if (a.ownedCited === true) t.cited += 1;
        if (a.retrievedNotCited === true) t.foundNotCited += 1;
      }
      if (Array.isArray(answer.companies)) {
        companiesKnown = true;
        for (const c of answer.companies) count(companies, normalizeForMatching(c.name), { name: c.name }, source);
      }
      for (const host of new Set((answer.references || []).filter((r) => r.host).map((r) => r.host.replace(/^www\./, '')))) count(sites, host, { host, isOwned: (answer.references || []).some((r) => r.isOwned && r.host.replace(/^www\./, '') === host) }, source);
    }
  }
  return { total, places: [...places.values()], companies: companiesKnown ? top(companies, limit) : null, sites: top(sites, limit) };
}

export default { buildInsights };
