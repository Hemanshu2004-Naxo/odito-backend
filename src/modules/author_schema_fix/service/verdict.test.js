import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { auditVerdict, crawlSawWrites, recordVerdict } from './verdict.js';

/** Pure: the reverify verdict for one fix record (audit rule on the fresh crawl + the live reading + the crawler's copy). */

const PERSON = 'https://clinic.example/#/schema/person/1';
const ARTICLE = 'https://clinic.example/post/#article';
const units = [
  { kind: 'person', userId: 1, nodeId: PERSON, fields: ['jobTitle'], values: { jobTitle: 'Eye surgeon' } },
  { kind: 'schema', issueKey: 'article_schema', ops: [{ op: 'schema_evidence.update', entity: 'article', node_id: ARTICLE, match: 'id', fields: { dateModified: '2026-12-01T10:00:00+00:00' } }] },
];
const writtenGraph = [
  { '@id': PERSON, '@type': 'Person', name: 'Dr Rao', jobTitle: 'Eye surgeon' },
  { '@id': ARTICLE, '@type': 'BlogPosting', headline: 'Cataract', dateModified: '2026-12-01T10:00:00+00:00' },
];
const oldGraph = [{ '@id': PERSON, '@type': 'Person', name: 'Dr Rao' }, { '@id': ARTICLE, '@type': 'BlogPosting', headline: 'Cataract' }];
const record = { target: { issueKey: 'article_schema', ruleId: 'article_schema', units } };
const liveFacts = { rendered: { graph: writtenGraph, signals: { heading_outline: [] } }, content: { headings: [] } };
const open = [{ rule_id: 'article_schema', data_path: 'structured_data.article.incomplete', issue_message: 'Article schema missing required fields: dateModified' }];

describe('auditVerdict', () => {
  test('passes when no open row of the rule is left; other rules do not count', () => {
    assert.deepEqual(auditVerdict([{ rule_id: 'thin_content' }], { ruleId: 'article_schema', issueKey: 'article_schema' }), { passed: true, open: [] });
    assert.deepEqual(auditVerdict(open, { ruleId: 'article_schema', issueKey: 'article_schema' }), { passed: false, open: ['Article schema missing required fields: dateModified'] });
  });
  test('template-heading rows belong to the manual template issue, not to the content heading fix', () => {
    const rows = [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy.template' }];
    assert.equal(auditVerdict(rows, { ruleId: 'heading_hierarchy_skipped', issueKey: 'heading_hierarchy_skipped' }).passed, true);
    assert.equal(auditVerdict([...rows, { rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], { ruleId: 'heading_hierarchy_skipped', issueKey: 'heading_hierarchy_skipped' }).passed, false);
  });
});

describe('crawlSawWrites', () => {
  test('the crawler\'s copy carries the written values', () => {
    assert.equal(crawlSawWrites(units, { fresh: true, graph: writtenGraph, headings: [] }).saw, true);
    const stale = crawlSawWrites(units, { fresh: true, graph: oldGraph, headings: [] });
    assert.equal(stale.saw, false);
    assert.ok(stale.missing.some((m) => m.includes('jobTitle')));
  });
  test('no copy, or a copy older than the run, is not evidence', () => {
    assert.equal(crawlSawWrites(units, null).saw, false);
    assert.equal(crawlSawWrites(units, { fresh: false, graph: writtenGraph, headings: [] }).saw, false);
  });
  test('headings are matched by text and level (the copy has no block paths)', () => {
    const h = [{ kind: 'headings', issueKey: 'heading_hierarchy_skipped', adapter: 'gutenberg_heading', ops: [{ op: 'heading.set_level', text: 'Recovery', to: 3, locator: { block_path: [4] } }] }];
    assert.equal(crawlSawWrites(h, { fresh: true, graph: [], headings: [{ level: 3, text: 'Recovery' }] }).saw, true);
    assert.equal(crawlSawWrites(h, { fresh: true, graph: [], headings: [{ level: 4, text: 'Recovery' }] }).saw, false);
  });
});

describe('recordVerdict', () => {
  test('rule passes + change live -> verified', () => {
    const v = recordVerdict(record, { auditIssues: [], crawledPage: null, liveFacts });
    assert.equal(v.status, 'verified');
    assert.ok(v.fields.find((f) => f.field === 'audit rule article_schema').ok);
  });
  test('the change is not on the live page -> failed (WRITE_NOT_ON_PAGE), whatever the crawl says', () => {
    const v = recordVerdict(record, { auditIssues: [], crawledPage: null, liveFacts: { rendered: { graph: oldGraph } } });
    assert.deepEqual([v.status, v.reasonCode], ['failed', 'WRITE_NOT_ON_PAGE']);
  });
  test('rule still fails and the crawler saw the change -> failed (AUDIT_RULE_STILL_FAILS)', () => {
    const v = recordVerdict(record, { auditIssues: open, crawledPage: { fresh: true, graph: writtenGraph, headings: [] }, liveFacts });
    assert.deepEqual([v.status, v.reasonCode], ['failed', 'AUDIT_RULE_STILL_FAILS']);
    assert.match(v.reasons[0], /missing required fields: dateModified/);
  });
  test('rule still fails but the crawler saw an older copy -> unverifiable (CRAWL_SAW_OLDER_COPY), never a rollback', () => {
    const v = recordVerdict(record, { auditIssues: open, crawledPage: { fresh: true, graph: oldGraph, headings: [] }, liveFacts });
    assert.deepEqual([v.status, v.reasonCode], ['unverifiable', 'CRAWL_SAW_OLDER_COPY']);
  });
});
