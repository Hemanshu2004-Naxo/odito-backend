import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import {
  RETIRED_GEO_RULE_IDS, isRetiredGeoRule, geoIssueMatch,
  getGEOHubIssues, getGEOHubIssueDetail, getGEOHubData,
} from './aiHubController.js';

// GEO-G3 ("AggregateRating Schema Missing") is retired in the Python pipeline
// (python_workers/.../ai_v2/rules/retired.py): a business's own LocalBusiness /
// Organization reviews are self-serving. Older audit snapshots still hold GEO-G3
// ai_issues; the GEO Hub must not show them as actionable findings.
// No database: mongoose.connection.db is replaced by an in-memory fake that
// applies the same $match / find filters the controller builds.

const PID = '6ac4bf78867ae9b647ec8478';
const JOB = new mongoose.Types.ObjectId();

function matches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    const actual = doc[k];
    if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && ('$nin' in v || '$in' in v)) {
      if (v.$in && !v.$in.includes(actual)) return false;
      if (v.$nin && v.$nin.includes(actual)) return false;
      return true;
    }
    return String(actual) === String(v);
  });
}

function fakeDb(issues) {
  const cursor = (rows) => ({
    sort: () => cursor(rows), limit: () => cursor(rows), project: () => cursor(rows),
    next: async () => rows[0] ?? null, toArray: async () => rows,
  });
  const aggregateIssues = (pipeline) => {
    let rows = issues.filter((d) => matches(d, pipeline[0].$match));
    const group = pipeline.find((s) => s.$group)?.$group;
    if (group && group._id === '$rule_id') {
      const by = new Map();
      for (const d of rows) {
        const g = by.get(d.rule_id) ?? { _id: d.rule_id, card: d.card, issue_title: d.issue_title, severity: d.severity, pages_affected: 0, affected_urls: [] };
        g.pages_affected += 1; g.affected_urls.push(d.url); by.set(d.rule_id, g);
      }
      rows = [...by.values()];
    } else if (group && group._id === '$severity') {
      const by = new Map();
      for (const d of rows) by.set(d.severity, (by.get(d.severity) ?? 0) + 1);
      rows = [...by].map(([_id, count]) => ({ _id, count }));
    }
    return cursor(rows);
  };
  return {
    collection(name) {
      if (name === 'ai_projects') return { find: () => cursor([{ project_id: PID, job_id: JOB, computed_at: new Date(), hubs: { geo: {} } }]) };
      if (name === 'ai_issues') return { aggregate: aggregateIssues, find: (f) => cursor(issues.filter((d) => matches(d, f))) };
      return { aggregate: () => cursor([]), countDocuments: async () => 0, find: () => cursor([]) };
    },
  };
}

const ISSUES = [
  { project_id: PID, job_id: JOB, hub: 'geo', rule_id: 'GEO-G3', severity: 'medium', url: 'https://k.example/', issue_title: 'AggregateRating Schema Missing' },
  { project_id: PID, job_id: JOB, hub: 'geo', rule_id: 'GEO-062', severity: 'low', url: 'https://k.example/', issue_title: 'Google Maps Embed Missing' },
];

function res() {
  return { body: null, statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

let original;
before(() => {
  original = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  Object.defineProperty(mongoose.connection, 'db', { value: fakeDb(ISSUES), configurable: true, writable: true });
});
after(() => {
  if (original) Object.defineProperty(mongoose.connection, 'db', original);
  else delete mongoose.connection.db;
});

describe('retired GEO rules', () => {
  test('GEO-G3 is retired and excluded from the snapshot issue match', () => {
    assert.deepEqual([...RETIRED_GEO_RULE_IDS], ['GEO-G3']);
    assert.equal(isRetiredGeoRule('GEO-G3'), true);
    assert.equal(isRetiredGeoRule('GEO-062'), false);
    assert.deepEqual(geoIssueMatch('p', 'j').rule_id, { $nin: ['GEO-G3'] });
    assert.equal(geoIssueMatch('p', 'j', { rule_id: 'GEO-062' }).rule_id, 'GEO-062');
  });

  test('issue list of an older snapshot that holds GEO-G3 omits it', async () => {
    const r = res();
    await getGEOHubIssues({ params: { projectId: PID } }, r);
    assert.equal(r.body.success, true);
    assert.deepEqual(r.body.data.issues.map((i) => i.rule_id), ['GEO-062']);
  });

  test('issue detail for GEO-G3 is not served as an actionable finding', async () => {
    const r = res();
    await getGEOHubIssueDetail({ params: { projectId: PID, ruleId: 'GEO-G3' } }, r);
    assert.deepEqual(r.body, { success: true, data: null, reason: 'retired' });
    const ok = res();
    await getGEOHubIssueDetail({ params: { projectId: PID, ruleId: 'GEO-062' } }, ok);
    assert.equal(ok.body.data.rule_id, 'GEO-062');
  });

  test('GEO Hub severity distribution and signals do not count GEO-G3', async () => {
    const r = res();
    await getGEOHubData({ params: { projectId: PID } }, r);
    assert.equal(r.body.success, true, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.issue_distribution, { total: 1, critical: 0, high: 0, medium: 0, low: 1 });
    assert.equal(r.body.data.validation.some((v) => v.id === 'org_schema'), false);
  });
});
