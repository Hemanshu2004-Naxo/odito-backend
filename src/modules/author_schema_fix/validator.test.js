import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan } from './validator.js';
import { runEngine } from './rules/engine.js';
import { WRITE_OPS } from './rules/operations.js';
import { naxonifyFacts, goodAuthorFacts, withEnv, outlineFacts, clone } from './rules/__fixtures__/facts.js';

const byKey = (r) => Object.fromEntries(r.issues.map((i) => [i.key, i]));
const plan = (issues) => ({ issues });
const issue = (rule_id, ops, status = 'auto_fix') => ({ key: rule_id, rule_id, status, ops, notes: [], reasons: [] });
const articleOp = (fields, sources, extra = {}) => ({ op: 'schema_evidence.update', entity: 'article', node_id: 'https://naxonify.com/technical-seo/#richSnippet', create: false, match: 'id', fields, sources, ...extra });
const personOp = (fields, sources, extra = {}) => ({ op: 'schema_evidence.update', entity: 'person', node_id: 'https://naxonify.com/author/jane-smith/', author_user_id: 1, create: false, fields, sources, ...extra });

const failed = (v, key) => {
  const i = byKey(v)[key];
  assert.equal(i.status, 'manual_required', JSON.stringify(i.validation));
  assert.equal(i.validation.passed, false);
  assert.ok(!i.ops.some((o) => WRITE_OPS.has(o.op)), 'no write op may survive a failed validation');
  assert.equal(i.ops.at(-1).code, 'validation_failed');
  return i.validation.problems.join(' | ');
};

describe('plans straight from the rule engine pass', () => {
  test('naxonify: the 23-heading shift passes and stays approval_required; ask-only issues untouched', async () => {
    const facts = naxonifyFacts();
    const v = validatePlan(facts, await runEngine(facts, { all: true }));
    const r = byKey(v);
    assert.equal(r.heading_hierarchy_skipped.status, 'approval_required');
    assert.deepEqual(r.heading_hierarchy_skipped.validation, { passed: true, problems: [], writes: 23 });
    assert.equal(r.author_name_bio.status, 'needs_input');
    assert.equal(r.author_name_bio.validation.writes, 0);
  });

  test('every engine fixture: all write issues validate', async () => {
    const renamed = goodAuthorFacts();
    renamed.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/author/jane-smith/').name = 'jsmith';
    const noArticle = withEnv(naxonifyFacts(), { seo_plugin: 'none' });
    noArticle.rendered.graph = noArticle.rendered.graph.filter((n) => n['@type'] !== 'BlogPosting');
    const cases = [renamed, noArticle, outlineFacts({ builder: 'classic', headings: [[2, 'A'], [4, 'B']] }),
      outlineFacts({ builder: 'divi', headings: [[2, 'A'], [4, 'B']] }), outlineFacts({ headings: [[1, 'Big'], [4, 'Point']] })];
    for (const f of cases) {
      const v = validatePlan(f, await runEngine(f, { all: true }));
      for (const i of v.issues) assert.equal(i.validation.passed, true, `${i.key}: ${i.validation.problems.join(' | ')}`);
    }
  });

  test('no SEO plugin: created Article + its author reference rebuild into a clean graph', async () => {
    const f = withEnv(naxonifyFacts(), { seo_plugin: 'none' });
    f.rendered.graph = f.rendered.graph.filter((n) => n['@type'] !== 'BlogPosting');
    const v = validatePlan(f, await runEngine(f, { auditIssues: [{ rule_id: 'article_schema' }] }));
    const art = v.graph.find((n) => n['@type'] === 'Article');
    assert.equal(art.author['@id'], 'https://naxonify.com/author/admin/');
    assert.equal(v.graph.filter((n) => ['Article', 'BlogPosting'].includes(n['@type'])).length, 1);
  });
});

describe('what apply writes is what the later issues are checked against', () => {
  test('no SEO plugin, nothing on the page: Article + Person + expertise validate into one named Person the Article points at', async () => {
    const f = withEnv(goodAuthorFacts(), { seo_plugin: 'none' });
    f.rendered.graph = f.rendered.graph.filter((n) => !['BlogPosting', 'Person'].includes(n['@type']));
    Object.assign(f.authors[0], { existing_person_id: null, person_id: { value: 'https://naxonify.com/#/schema/person/abc123', stored: true } });
    const v = validatePlan(f, await runEngine(f, { auditIssues: ['article_schema', 'person_schema_linked'].map((rule_id) => ({ rule_id })) }));
    for (const i of v.issues) assert.equal(i.validation.passed, true, `${i.key}: ${i.validation.problems.join(' | ')}`);
    const persons = v.graph.filter((n) => n['@type'] === 'Person');
    assert.equal(persons.length, 1);
    assert.equal(persons[0].name, 'Jane Smith');
    assert.equal(persons[0].jobTitle, 'SEO Lead');
    assert.equal(v.graph.find((n) => n['@type'] === 'Article').author['@id'], persons[0]['@id']);
  });

  test('an offer issue is not written by apply, so a later issue may not rely on what it would add', () => {
    const f = goodAuthorFacts();
    f.rendered.graph = f.rendered.graph.filter((n) => n['@type'] !== 'Person');
    delete f.rendered.graph.find((n) => n['@type'] === 'BlogPosting').author;
    const create = personOp({ name: 'Jane Smith' }, { name: 'wordpress.authors.display_name' }, { create: true });
    const later = personOp({ jobTitle: 'SEO Lead' }, { jobTitle: 'odito_meta.job_title' });
    const offered = validatePlan(f, plan([issue('author_name_bio', [create], 'offer'), issue('person_schema_linked', [later])]));
    assert.match(failed(offered, 'person_schema_linked'), /not on the page and the op does not create it/);
    const written = validatePlan(f, plan([issue('author_name_bio', [create]), issue('person_schema_linked', [later])]));
    assert.equal(byKey(written).person_schema_linked.validation.passed, true);
  });

  test('a new Person without a name is refused', () => {
    const f = goodAuthorFacts();
    f.rendered.graph = f.rendered.graph.filter((n) => n['@type'] !== 'Person');
    delete f.rendered.graph.find((n) => n['@type'] === 'BlogPosting').author;
    const nameless = personOp({ jobTitle: 'SEO Lead' }, { jobTitle: 'odito_meta.job_title' }, { create: true });
    assert.match(failed(validatePlan(f, plan([issue('person_schema_linked', [nameless])])), 'person_schema_linked'), /would have no name/);
  });
});

describe('trace: every value must come from the facts', () => {
  test('headline that is not the post title, a shifted date, an unknown source', () => {
    const f = naxonifyFacts();
    const v = validatePlan(f, plan([issue('article_schema', [articleOp(
      { headline: 'Best SEO agency in the world', datePublished: '2026-12-09T06:10:22Z', image: 'https://evil.example/x.png' },
      { headline: 'wordpress.post.title', datePublished: 'wordpress.post.date+timezone', image: 'llm.guess' })])]));
    const p = failed(v, 'article_schema');
    assert.match(p, /headline: not the post title/);
    assert.match(p, /datePublished: value does not match/);
    assert.match(p, /unknown source "llm.guess"/);
  });

  test('Person values: knowsAbout not in the profile, archive URL of a noindexed archive', () => {
    const f = goodAuthorFacts();
    f.authors[0].archive = { ok: true, indexable: false };
    const v = validatePlan(f, plan([issue('person_schema_linked', [personOp(
      { knowsAbout: ['Brain surgery'], url: 'https://naxonify.com/author/jane-smith/' },
      { knowsAbout: 'odito_meta.knows_about', url: 'wordpress.authors.archive_url' })])]));
    const p = failed(v, 'person_schema_linked');
    assert.match(p, /knowsAbout: not from the author profile/);
    assert.match(p, /archive is not indexable/);
  });

  test('photo: a Gravatar not confirmed to exist is never written', () => {
    const f = goodAuthorFacts();
    f.authors[0].avatar = { source: 'gravatar', url: 'https://secure.gravatar.com/avatar/abc?s=512&d=404', gravatar_hash: 'abc', gravatar_exists: null };
    const v = validatePlan(f, plan([issue('author_photo', [personOp({ image: f.authors[0].avatar.url }, { image: 'wordpress.authors.avatar.gravatar' })])]));
    assert.match(failed(v, 'author_photo'), /no confirmed real photo/);
  });

  test('a Person op for someone who is not this post\'s author, or at another @id', () => {
    const f = goodAuthorFacts();
    const v = validatePlan(f, plan([
      issue('author_name_bio', [personOp({ name: 'Jane Smith' }, { name: 'wordpress.authors.display_name' }, { author_user_id: 99 })]),
      issue('author_photo', [personOp({ name: 'Jane Smith' }, { name: 'wordpress.authors.display_name' }, { node_id: 'https://naxonify.com/#person' })]),
    ]));
    assert.match(failed(v, 'author_name_bio'), /author 99 is not an author of this post/);
    assert.match(failed(v, 'author_photo'), /not this author's Person @id/);
  });
});

describe('graph rebuild', () => {
  test('placeholder name is never published as a Person, even when it is the WordPress display name', () => {
    const f = naxonifyFacts();
    f.authors[0].existing_person_id = null; // force a new Person at the hashed id
    const op = { op: 'schema_evidence.update', entity: 'person', node_id: f.authors[0].person_id.value, author_user_id: 1, create: true, fields: { name: 'admin' }, sources: { name: 'wordpress.authors.display_name' } };
    assert.match(failed(validatePlan(f, plan([issue('author_name_bio', [op])])), 'author_name_bio'), /Person "admin" is not a real name/);
  });

  test('a second Person for the same author, a second Article, a broken author reference', () => {
    const f = goodAuthorFacts();
    const second = { op: 'schema_evidence.update', entity: 'person', node_id: f.authors[0].person_id.value, author_user_id: 1, create: true, fields: { name: 'Jane Smith' }, sources: { name: 'wordpress.authors.display_name' } };
    assert.match(failed(validatePlan(f, plan([issue('author_name_bio', [second])])), 'author_name_bio'), /2 Person nodes for author 1/);

    const newArticle = articleOp({ headline: f.post.title.slice(0, 110) }, { headline: 'wordpress.post.title' }, { node_id: 'https://naxonify.com/technical-seo/#article', create: true });
    assert.match(failed(validatePlan(f, plan([issue('article_schema', [newArticle])])), 'article_schema'), /2 Article nodes/);

    const f2 = withEnv(naxonifyFacts(), { seo_plugin: 'none' });
    f2.rendered.graph = f2.rendered.graph.filter((n) => n['@id'] !== 'https://naxonify.com/author/admin/');
    delete f2.rendered.graph.find((n) => n['@type'] === 'BlogPosting').author; // no broken reference before the op
    const ref = articleOp({ author: { '@id': 'https://naxonify.com/author/admin/' } }, { author: 'wordpress.authors[0].person_id' });
    assert.match(failed(validatePlan(f2, plan([issue('article_schema', [ref])])), 'article_schema'), /broken @id reference/);
  });

  test('set_type / remove_node: stale types, missing or referenced nodes, nested (not page-level) nodes', () => {
    const f = naxonifyFacts();
    const v = validatePlan(f, plan([
      issue('invalid_schema_type', [{ op: 'jsonld.set_type', node_id: 'https://naxonify.com/technical-seo/#webpage', from: ['AboutPage'], to: 'WebPage' }]),
    ]));
    assert.match(failed(v, 'invalid_schema_type'), /is WebPage, not AboutPage/);
    const v2 = validatePlan(f, plan([issue('invalid_schema_type', [{ op: 'jsonld.remove_node', node_id: 'https://naxonify.com/#website', types: ['WebSite'] }])]));
    assert.match(failed(v2, 'invalid_schema_type'), /referenced by another node/);
    const v3 = validatePlan(f, plan([issue('invalid_schema_type', [{ op: 'jsonld.remove_node', node_id: 'https://naxonify.com/author/admin/', types: ['Person'] }])]));
    assert.match(failed(v3, 'invalid_schema_type'), /not a page-level node/);
  });
});

describe('headings', () => {
  test('stale location, changed text, wrong current level', async () => {
    const f = naxonifyFacts();
    const p = await runEngine(f, { auditIssues: [{ rule_id: 'heading_hierarchy_skipped' }] });
    const tamper = (fn) => { const c = clone(p); fn(c.issues[0].ops); return failed(validatePlan(f, c), 'heading_hierarchy_skipped'); };
    assert.match(tamper((ops) => { ops[0].locator.block_path = [999]; }), /no heading at that location/);
    assert.match(tamper((ops) => { ops[0].text = 'Something else'; }), /the heading there reads "What Is Technical SEO\?"/);
    assert.match(tamper((ops) => { ops[0].from = 2; ops[0].to = 1; }), /it is H3, not H2/);
  });

  test('a partial shift that still leaves a skip is refused (no half outline)', async () => {
    const f = naxonifyFacts();
    const p = await runEngine(f, { auditIssues: [{ rule_id: 'heading_hierarchy_skipped' }] });
    p.issues[0].ops = p.issues[0].ops.filter((o) => o.from === 3); // H4s left as H4 under new H2s
    assert.match(failed(validatePlan(f, p), 'heading_hierarchy_skipped'), /still skip levels: H2 → H4/);
  });

  test('issues accumulate: a later op on a heading an earlier issue changed sees the new level', () => {
    const f = outlineFacts({ headings: [[1, 'Big'], [2, 'A']] });
    const op = { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: 77, locator: { block_path: [0] }, text: 'Big', from: 1, to: 2 };
    const v = validatePlan(f, plan([issue('multiple_h1_tags', [op]), issue('heading_hierarchy_skipped', [{ ...op }])]));
    assert.equal(byKey(v).multiple_h1_tags.validation.passed, true);
    assert.match(failed(v, 'heading_hierarchy_skipped'), /it is H2, not H1/);
  });

  test('op for another post, classic markup that is not unique', () => {
    const f = outlineFacts({ builder: 'classic', headings: [[2, 'A'], [4, 'B']], classic: { 1: { occurrences: 2 } } });
    const op = { op: 'heading.retag', adapter: 'classic_heading', post_id: 77, locator: { offset: 200, tag_html: '<h4>B</h4>' }, text: 'B', from: 4, to: 3 };
    assert.match(failed(validatePlan(f, plan([issue('heading_hierarchy_skipped', [op])])), 'heading_hierarchy_skipped'), /markup is not unique/);
    assert.match(failed(validatePlan(f, plan([issue('heading_hierarchy_skipped', [{ ...op, post_id: 5 }])])), 'heading_hierarchy_skipped'), /op is for post 5, not 77/);
  });

  test('multiple H1: a plan that leaves two H1s is refused', () => {
    const f = outlineFacts({ templateH1: false, headings: [[1, 'One'], [1, 'Two'], [1, 'Three']] });
    const op = { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: 77, locator: { block_path: [4] }, text: 'Three', from: 1, to: 2 };
    assert.match(failed(validatePlan(f, plan([issue('multiple_h1_tags', [op])])), 'multiple_h1_tags'), /2 H1 headings remain/);
  });
});

test('a malformed op fails the whole issue; issues without writes pass untouched', () => {
  const f = naxonifyFacts();
  const v = validatePlan(f, plan([
    issue('invalid_schema_type', [{ op: 'jsonld.set_type', node_id: 'x', from: ['A'], to: 'lowercase' }]),
    issue('author_name_bio', [{ op: 'author_meta.request', author_user_id: 1, fields: ['bio'] }], 'needs_input'),
  ]));
  assert.match(failed(v, 'invalid_schema_type'), /to must be one schema.org type/);
  assert.equal(byKey(v).author_name_bio.status, 'needs_input');
});
