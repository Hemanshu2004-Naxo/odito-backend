import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { schemaPreviewOf, latestPlan } from './fixPlanService.js';

const webpage = { '@type': 'WebPage', '@id': 'https://site.test/ai/#webpage' };
const article = { '@type': 'Article', '@id': 'https://site.test/ai/#richSnippet', headline: 'AI Automation', author: { '@id': 'https://site.test/#person-1' } };
const person = { '@type': 'Person', '@id': 'https://site.test/#person-1', name: 'Jane Doe' };

describe('schemaPreviewOf: current vs recommended schema (display only)', () => {
  test('a removed node: before is the node, after is null; whole-page after drops it', () => {
    const plan = {
      facts: { graph: [webpage, article] },
      issues: [{ key: 'invalid_schema_type', status: 'auto_fix', ops: [{ op: 'jsonld.remove_node', node_id: article['@id'], types: ['Article'] }] }],
    };
    const s = schemaPreviewOf(plan);
    assert.deepEqual(s.before, [webpage, article]);
    assert.deepEqual(s.after, [webpage]);
    assert.deepEqual(s.byIssue.invalid_schema_type, [{ nodeId: article['@id'], before: article, after: null }]);
  });

  test('updates apply in plan order and only for write statuses; the stored graph is not mutated', () => {
    const graph = [webpage, article, person];
    const plan = {
      facts: { graph },
      issues: [
        { key: 'person_role', status: 'auto_fix', ops: [{ op: 'schema_evidence.update', entity: 'person', node_id: person['@id'], fields: { jobTitle: 'SEO Lead' } }] },
        { key: 'article_schema', status: 'manual_required', ops: [{ op: 'schema_evidence.update', entity: 'article', node_id: article['@id'], fields: { headline: 'X' } }] },
      ],
    };
    const s = schemaPreviewOf(plan);
    assert.equal(s.byIssue.person_role[0].after.jobTitle, 'SEO Lead');
    assert.equal(s.byIssue.person_role[0].before.jobTitle, undefined);
    assert.equal(s.byIssue.article_schema, undefined);
    assert.equal(graph[2].jobTitle, undefined);
  });

  test('no stored graph or no schema change -> null', () => {
    assert.equal(schemaPreviewOf({ facts: {}, issues: [] }), null);
    assert.equal(schemaPreviewOf({ facts: { graph: [webpage] }, issues: [{ key: 'h', status: 'auto_fix', ops: [{ op: 'heading.retag' }] }] }), null);
  });
});

describe('latestPlan: an older plan without a saved graph borrows the stored crawl copy (display only)', () => {
  const oldPlan = () => ({
    _id: 'p1', projectId: 'proj', pageUrl: 'https://site.test/ai/', status: 'previewed', facts: { outline: [] },
    issues: [{ key: 'invalid_schema_type', status: 'auto_fix', ops: [{ op: 'jsonld.remove_node', node_id: article['@id'], types: ['Article'] }] }],
  });
  const fakePlan = (doc) => ({ findOne: () => ({ sort: async () => doc }) });

  test('graph filled from the stored copy -> current and recommended schema', async () => {
    const doc = oldPlan();
    const out = await latestPlan({ projectId: 'proj', taskId: 't' }, { Plan: fakePlan(doc), readCrawledPage: async () => ({ graph: [webpage, article] }) });
    assert.deepEqual(out.schema.after, [webpage]);
    assert.deepEqual(out.schema.byIssue.invalid_schema_type[0].before, article);
    assert.equal(doc.facts.graph, undefined); // never written back to the plan
  });

  test('a failed read leaves the plan as it was (no schema view, no error)', async () => {
    const out = await latestPlan({ projectId: 'proj', taskId: 't' }, { Plan: fakePlan(oldPlan()), readCrawledPage: async () => { throw new Error('db down'); } });
    assert.equal(out.schema, null);
    assert.equal(out.status, 'previewed');
  });
});
