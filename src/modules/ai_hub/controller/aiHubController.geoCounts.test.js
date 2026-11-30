import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import {
  geoRuleStatsFromScores, affectedPercent,
  getGEOHubData, getGEOHubIssues, getGEOHubIssueDetail,
} from './aiHubController.js';

// GEO Hub counts (audit 2026-11-26, Krishna Eye Centre): "applicable pages" used to be re-derived in Node from
// page_type (homepage/contact/location/about + generic pages with LocalBusiness schema) — ~129 pages on the
// snapshot while Python evaluates 4 — and "Pages affected %" was the severity impact score. Applicability now
// comes from ai_scores (Python's own PASS/FAIL/SKIPPED per page), the percentage is affected / applicable, and
// the detail carries each URL's own evidence. No database: mongoose.connection.db is an in-memory fake.

const PID = '6ac4bf78867ae9b647ec8478';
const JOB = new mongoose.Types.ObjectId();
const SITE = 'https://krishnaeyecentre.com';

const score = (url, results) => ({
  project_id: PID, url,
  hubs: { geo: { cards: {
    entity_authority:      { rules: { 'GEO-059': { result: results[0] }, 'GEO-060': { result: results[1] } } },
    knowledge_graph_score: { rules: { 'GEO-063': { result: results[2] } } },
    brand_corroboration:   { rules: { 'GEO-065': { result: 'FAIL' }, 'GEO-G3': { result: 'FAIL' } } },
  } } },
});

// The snapshot replayed with phase 2A/2B rules: 4 business-location pages evaluated, every other page SKIPPED.
const SCORES = [
  score(`${SITE}/`,                ['PASS', 'PASS', 'PASS']),
  score(`${SITE}/about-us`,        ['PASS', 'PASS', 'PASS']),
  score(`${SITE}/book-contact`,    ['PASS', 'PASS', 'PASS']),
  score(`${SITE}/krishna-contact`, ['PASS', 'PASS', 'FAIL']),
  ...Array.from({ length: 150 }, (_, i) => score(`${SITE}/post-${i}`, ['SKIPPED', 'SKIPPED', 'SKIPPED'])),
];
const ISSUES = [
  { project_id: PID, job_id: JOB, hub: 'geo', rule_id: 'GEO-063', severity: 'high', scope: 'page', url: `${SITE}/krishna-contact`,
    issue_title: 'City Name Missing from H1 or Opening Content', evidence: { city: 'Mumbai', in_h1: false, in_opening_content: false } },
  { project_id: PID, job_id: JOB, hub: 'geo', rule_id: 'GEO-065', severity: 'low', scope: 'domain', url: SITE, issue_title: 'Hreflang Missing', evidence: { hreflang_present: false } },
];

function matches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && ('$nin' in v || '$in' in v)) {
      return (!v.$in || v.$in.includes(doc[k])) && !(v.$nin ?? []).includes(doc[k]);
    }
    return String(doc[k]) === String(v);
  });
}
const cursor = (rows) => ({ sort: () => cursor(rows), limit: () => cursor(rows), project: () => cursor(rows), next: async () => rows[0] ?? null, toArray: async () => rows });
function fakeDb() {
  return {
    collection(name) {
      if (name === 'ai_projects') return { find: () => cursor([{ project_id: PID, job_id: JOB, computed_at: new Date(), pages_scored: SCORES.length, hubs: { geo: {} } }]) };
      if (name === 'ai_scores') return { find: (f) => cursor(SCORES.filter((d) => matches(d, f))) };
      if (name === 'ai_issues') {
        return {
          find: (f) => cursor(ISSUES.filter((d) => matches(d, f))),
          aggregate: (p) => {
            const rows = ISSUES.filter((d) => matches(d, p[0].$match));
            const g = p.find((s) => s.$group)?.$group;
            if (g?._id === '$severity') {
              const by = {}; for (const d of rows) by[d.severity] = (by[d.severity] ?? 0) + 1;
              return cursor(Object.entries(by).map(([_id, count]) => ({ _id, count })));
            }
            const by = new Map();
            for (const d of rows) {
              const x = by.get(d.rule_id) ?? { _id: d.rule_id, issue_title: d.issue_title, severity: d.severity, scope: d.scope, pages_affected: 0, affected_urls: [] };
              x.pages_affected += 1; x.affected_urls.push(d.url); by.set(d.rule_id, x);
            }
            return cursor([...by.values()]);
          },
        };
      }
      return { aggregate: () => cursor([]), find: () => cursor([]), countDocuments: async () => 0 };
    },
  };
}
const res = () => ({ body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

let original;
before(() => {
  original = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  Object.defineProperty(mongoose.connection, 'db', { value: fakeDb(), configurable: true, writable: true });
});
after(() => {
  if (original) Object.defineProperty(mongoose.connection, 'db', original);
  else delete mongoose.connection.db;
});

describe('GEO rule stats from ai_scores', () => {
  test('counts only pages the rule evaluated; retired rules are ignored', () => {
    const s = geoRuleStatsFromScores(SCORES);
    assert.deepEqual({ ...s['GEO-063'], failing_urls: undefined }, { applicable: 4, passed: 3, failing: 1, failing_urls: undefined });
    assert.deepEqual(s['GEO-063'].failing_urls, [`${SITE}/krishna-contact`]);
    assert.equal(s['GEO-059'].applicable, 4);
    assert.equal(s['GEO-G3'], undefined);
    assert.deepEqual(geoRuleStatsFromScores(undefined), {});
  });

  test('affected percent is affected / applicable, null without a denominator', () => {
    assert.equal(affectedPercent(1, 4), 25);
    assert.equal(affectedPercent(11, 11), 100);
    assert.equal(affectedPercent(3, 0), null);
    assert.equal(affectedPercent(3, null), null);
  });
});

describe('GEO Hub endpoints', () => {
  test('signals use Python applicability (4 pages), not the page-type census', async () => {
    const r = res();
    await getGEOHubData({ params: { projectId: PID } }, r);
    const lb = r.body.data.validation.find((v) => v.id === 'lb_schema');
    assert.deepEqual([lb.status, lb.passed_pages, lb.applicable_pages, lb.score], ['pass', 4, 4, 100]);
    const nap = r.body.data.validation.find((v) => v.id === 'nap');
    assert.deepEqual([nap.status, nap.applicable_pages, nap.score], ['not_applicable', 0, null]);
    assert.equal(r.body.data.validated_entities, 4);
  });

  test('issue list carries applicable pages and a real percentage; domain rules have none', async () => {
    const r = res();
    await getGEOHubIssues({ params: { projectId: PID } }, r);
    const byRule = Object.fromEntries(r.body.data.issues.map((i) => [i.rule_id, i]));
    assert.deepEqual([byRule['GEO-063'].pages_affected, byRule['GEO-063'].applicable_pages, byRule['GEO-063'].affected_percent], [1, 4, 25]);
    assert.deepEqual([byRule['GEO-065'].applicable_pages, byRule['GEO-065'].affected_percent, byRule['GEO-065'].rule_scope], [null, null, 'domain']);
    assert.equal('scope' in byRule['GEO-065'], false);
  });

  test('issue detail: counts agree with the list, each URL has its own evidence', async () => {
    const r = res();
    await getGEOHubIssueDetail({ params: { projectId: PID, ruleId: 'GEO-063' } }, r);
    const d = r.body.data;
    assert.deepEqual([d.pages_affected, d.applicable_pages, d.affected_percent, d.affected_urls.length], [1, 4, 25, 1]);
    assert.deepEqual(d.evidence_by_url[`${SITE}/krishna-contact`], { city: 'Mumbai', in_h1: false, in_opening_content: false });
  });

  test('a rule that fails nowhere says so instead of looking like a missing issue', async () => {
    const r = res();
    await getGEOHubIssueDetail({ params: { projectId: PID, ruleId: 'GEO-060' } }, r);
    assert.deepEqual(r.body, { success: true, data: null, reason: 'no_findings', applicable_pages: 4 });
  });
});
