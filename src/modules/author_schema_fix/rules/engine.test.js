import { test, describe } from 'node:test';
import { validatePlan } from '../validator.js';
import assert from 'node:assert/strict';
import { runEngine, RULE_ORDER } from './engine.js';
import { planHeadingHierarchy, planMultipleH1, shiftLevels, headingKey } from './headings.js';
import { planArticleFacts } from './articleFacts.js';
import { planPageType } from './pageType.js';
import { planAuthor, planExpertise, planPhoto, sameImage } from './author.js';
import { opProblems, OP_TYPES } from './operations.js';
import { localToIso, gmtDriftMinutes, classifyAuthorName } from './factsHelpers.js';
import { createJudgments } from './judgments.js';
import { naxonifyFacts, goodAuthorFacts, withEnv, outlineFacts, clone } from './__fixtures__/facts.js';

const byKey = (r) => Object.fromEntries(r.issues.map((i) => [i.key, i]));
const retags = (ops) => ops.filter((o) => o.op === 'heading.retag' || o.op === 'builder.heading_level').map((o) => [o.text, o.from, o.to]);

describe('naxonify.com/technical-seo (real capture: Rank Math, Gutenberg, author "admin")', () => {
  test('whole plan: exact statuses', async () => {
    const r = byKey(await runEngine(naxonifyFacts(), { all: true }));
    assert.deepEqual(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.status])), {
      invalid_schema_type: 'not_applicable', article_schema: 'pass', author_name_bio: 'needs_input',
      person_schema_linked: 'needs_input', author_photo: 'needs_input', multiple_h1_tags: 'pass', heading_hierarchy_skipped: 'approval_required',
    });
  });

  test('G level shift: every H3 -> H2 and every H4 -> H3 (siblings stay siblings), nothing else', async () => {
    const r = byKey(await runEngine(naxonifyFacts(), { auditIssues: [{ rule_id: 'heading_hierarchy_skipped', severity: 'medium' }] }));
    const ops = r.heading_hierarchy_skipped.ops;
    assert.equal(ops.length, 23);
    assert.ok(ops.every((o) => o.op === 'heading.retag' && o.adapter === 'gutenberg_heading' && o.post_id === 335 && o.to === o.from - 1));
    assert.deepEqual(ops.slice(0, 5).map((o) => [o.locator.block_path[0], o.text, o.from, o.to]), [
      [1, 'What Is Technical SEO?', 3, 2], [3, 'Start With a Site Audit', 3, 2], [5, '10 Smart Fixes', 3, 2],
      [7, '1. Fix Crawl Errors', 4, 3], [9, '2. Clean Up Your Robots.txt', 4, 3]]);
    assert.deepEqual(ops.at(-1), { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: 335, locator: { block_path: [45] }, text: 'References', from: 3, to: 2, keep: { anchor: null, class_name: null } });
    // 23 headings change: more than 5, so the plan waits for preview + approve.
    assert.equal(r.heading_hierarchy_skipped.status, 'approval_required');
    assert.deepEqual(r.heading_hierarchy_skipped.approval, { reason: 'large_heading_change', headings_changed: 23, auto_apply_max: 5 });
  });

  test('heading size gate counts F + G together: 5 changes auto-apply, 6 need approval', async () => {
    const five = outlineFacts({ headings: [[1, 'Intro'], [4, 'a'], [4, 'b'], [4, 'c'], [4, 'd']] });
    const r5 = byKey(await runEngine(five, { auditIssues: [{ rule_id: 'multiple_h1_tags' }, { rule_id: 'heading_hierarchy_skipped' }] }));
    assert.deepEqual([r5.multiple_h1_tags.status, r5.heading_hierarchy_skipped.status], ['auto_fix', 'auto_fix']);
    const six = outlineFacts({ headings: [[1, 'Intro'], [4, 'a'], [4, 'b'], [4, 'c'], [4, 'd'], [4, 'e']] });
    const r6 = byKey(await runEngine(six, { auditIssues: [{ rule_id: 'multiple_h1_tags' }, { rule_id: 'heading_hierarchy_skipped' }] }));
    assert.deepEqual([r6.multiple_h1_tags.status, r6.heading_hierarchy_skipped.status], ['approval_required', 'approval_required']);
  });

  test('complete Rank Math Article -> false_positive; valid -05:00 dates are not "corrected"; date_gmt drift reported', () => {
    const r = planArticleFacts(naxonifyFacts(), { issue: { rule_id: 'article_schema' } });
    assert.equal(r.status, 'false_positive');
    assert.deepEqual(r.ops, []);
    assert.match(r.notes[0], /5 h off .*America\/New_York/);
  });

  test('author "admin": asks for a real name and bio, offers the author box, never publishes "admin" as a Person', async () => {
    const r = await planAuthor(naxonifyFacts(), { issue: { rule_id: 'author_name_bio' } });
    assert.deepEqual(r.ops.map((o) => o.op), ['author_meta.request', 'author_box.enable_offer']);
    assert.deepEqual(r.ops[0].fields, ['display_name', 'bio']);
    assert.deepEqual(r.ops[1].requires, ['display_name', 'bio']);
    assert.ok(!r.ops.some((o) => o.op === 'schema_evidence.update'));
  });

  test('the box preview carries the job title; an author box that is ON but not on the page is a manual step, not the same offer', async () => {
    const facts = naxonifyFacts();
    facts.authors[0].job_title = 'SEO lead';
    const offered = await planAuthor(facts, { issue: { rule_id: 'author_name_bio' } });
    assert.equal(offered.ops.find((o) => o.op === 'author_box.enable_offer').preview.job_title, 'SEO lead');
    facts.authors[0].odito_author_box = true;
    const on = await planAuthor(facts, { issue: { rule_id: 'author_name_bio' } });
    assert.ok(!on.ops.some((o) => o.op === 'author_box.enable_offer'));
    const step = on.ops.find((o) => o.op === 'manual.instruction');
    assert.equal(step.code, 'author_box_not_shown');
    assert.match(step.text, /Purge your site's page cache/);
    assert.equal(on.status, 'manual_required');
    const photo = await planPhoto(facts, { issue: { rule_id: 'author_photo' } });
    assert.ok(photo.ops.some((o) => o.code === 'author_box_not_shown'));
  });

  test('photo: existing Gravatar is the photo, but the alt needs a real name first', async () => {
    const r = await planPhoto(naxonifyFacts(), { issue: { rule_id: 'author_photo' } });
    assert.deepEqual(r.ops.map((o) => [o.op, o.fields || o.requires]), [['author_box.enable_offer', ['display_name']], ['author_meta.request', ['display_name']]]);
    const none = await planPhoto(naxonifyFacts({ gravatarExists: false }), { issue: {} });
    assert.deepEqual(none.ops.map((o) => [o.op, o.fields]), [['author_meta.request', ['avatar', 'display_name']]]);
    assert.match(none.reasons[0], /default avatar/);
  });
});

describe('good author (Gutenberg, Rank Math): everything already right', () => {
  test('author, expertise and photo are false positives with no ops', async () => {
    const r = byKey(await runEngine(goodAuthorFacts(), { auditIssues: ['author_name_bio', 'person_schema_linked', 'author_photo'].map((rule_id) => ({ rule_id })) }));
    for (const k of ['author_name_bio', 'person_schema_linked', 'author_photo']) {
      assert.equal(r[k].status, 'false_positive', k);
      assert.deepEqual(r[k].ops, [], k);
    }
  });

  test('a renamed author: Person name + url updated (keyed per author), no box offer since the box is right', async () => {
    const f = goodAuthorFacts();
    f.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/author/jane-smith/').name = 'jsmith';
    const r = await planAuthor(f, { issue: {} });
    assert.equal(r.status, 'auto_fix');
    assert.deepEqual(r.ops, [{ op: 'schema_evidence.update', entity: 'person', node_id: 'https://naxonify.com/author/jane-smith/', author_user_id: 1, create: false,
      fields: { name: 'Jane Smith' }, sources: { name: 'wordpress.authors.display_name' } }]);
  });

  test('expertise from Odito author meta; missing role is requested, never invented', async () => {
    const f = goodAuthorFacts();
    const p = f.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/author/jane-smith/');
    delete p.jobTitle; delete p.knowsAbout;
    const r = await planExpertise(f, { issue: {} });
    assert.deepEqual(r.ops, [{ op: 'schema_evidence.update', entity: 'person', node_id: 'https://naxonify.com/author/jane-smith/', author_user_id: 1, create: false,
      fields: { jobTitle: 'SEO Lead', knowsAbout: ['Technical SEO', 'Site audits'] }, sources: { jobTitle: 'odito_meta.job_title', knowsAbout: 'odito_meta.knows_about' } }]);
    f.authors[0].job_title = null;
    const ask = await planExpertise(f, { issue: {} });
    assert.equal(ask.status, 'needs_input');
    assert.deepEqual(ask.ops.find((o) => o.op === 'author_meta.request').fields, ['job_title']);
  });
});

describe('Article facts (B): only missing or wrong fields', () => {
  test('missing image + wrong publish time: exactly those two fields', () => {
    const f = naxonifyFacts();
    const a = f.rendered.graph.find((n) => n['@type'] === 'BlogPosting');
    delete a.image;
    a.datePublished = '2026-12-09T06:10:22Z'; // 5 h off from the post's local time in New York
    const r = planArticleFacts(f, { issue: {} });
    assert.equal(r.status, 'auto_fix');
    assert.deepEqual(r.ops, [{ op: 'schema_evidence.update', entity: 'article', node_id: 'https://naxonify.com/technical-seo/#richSnippet', create: false, match: 'id',
      fields: { datePublished: '2026-12-09T06:10:22-05:00', image: 'https://naxonify.com/wp-content/uploads/2026/12/technical-seo-made-simple-10-fixes-that-help-google-rank-you-1.png' },
      sources: { datePublished: 'wordpress.post.date+timezone', image: 'wordpress.post.featured_image' } }]);
  });

  test('same instant written in UTC is accepted (offsets are not "wrong")', () => {
    const f = naxonifyFacts();
    f.rendered.graph.find((n) => n['@type'] === 'BlogPosting').datePublished = '2026-12-09T11:10:22Z';
    assert.equal(planArticleFacts(f, { issue: {} }).status, 'false_positive');
  });

  test('no SEO plugin and no Article: full Article created from WordPress facts', () => {
    const f = withEnv(naxonifyFacts(), { seo_plugin: 'none' });
    f.rendered.graph = f.rendered.graph.filter((n) => n['@type'] !== 'BlogPosting');
    const r = planArticleFacts(f, { issue: {} });
    assert.equal(r.ops[0].create, true);
    assert.deepEqual(Object.keys(r.ops[0].fields), ['headline', 'datePublished', 'dateModified', 'image', 'author', 'publisher', 'mainEntityOfPage']);
    assert.equal(r.ops[0].fields.author['@id'], 'https://naxonify.com/author/admin/');
  });

  test('no SEO plugin + theme microdata/RDFa Article (Astra, GeneratePress, Genesis): manual, no second Article', () => {
    for (const inline of [{ microdata_types: ['CreativeWork', 'Person'], rdfa_types: [] }, { microdata_types: [], rdfa_types: ['BlogPosting'] }]) {
      const f = withEnv(naxonifyFacts(), { seo_plugin: 'none' });
      f.rendered.graph = f.rendered.graph.filter((n) => n['@type'] !== 'BlogPosting');
      f.rendered.signals.inline_schema = inline;
      const r = planArticleFacts(f, { issue: {} });
      assert.equal(r.status, 'manual_required');
      assert.equal(r.ops.length, 1);
      assert.equal(r.ops[0].code, 'inline_article_markup');
    }
    const unknown = withEnv(naxonifyFacts(), { seo_plugin: 'none' });
    unknown.rendered.graph = unknown.rendered.graph.filter((n) => n['@type'] !== 'BlogPosting');
    delete unknown.rendered.signals.inline_schema;
    assert.throws(() => planArticleFacts(unknown, { issue: {} }), /inline_schema/); // the engine turns this into planning_error
  });

  test('AIOSEO (out of v1 scope): manual_required, no write op', () => {
    const f = withEnv(naxonifyFacts(), { seo_plugin: 'aioseo' });
    delete f.rendered.graph.find((n) => n['@type'] === 'BlogPosting').image;
    const r = planArticleFacts(f, { issue: {} });
    assert.equal(r.status, 'manual_required');
    assert.deepEqual(r.ops.map((o) => o.code), ['seo_plugin_not_supported']);
  });

  test('a page (not a post) without Article markup is not an article', () => {
    const f = naxonifyFacts();
    f.page.post_type = 'page';
    f.rendered.graph = f.rendered.graph.filter((n) => n['@type'] !== 'BlogPosting');
    f.rendered.signals.schema.article_count = 0;
    assert.equal(planArticleFacts(f, { issue: {} }).status, 'not_applicable');
  });
});

describe('page type (A)', () => {
  const serviceFacts = () => {
    const f = withEnv(naxonifyFacts(), { seo_plugin: 'yoast' });
    f.rendered.graph.push({ '@type': 'Product', '@id': 'https://naxonify.com/technical-seo/#product', name: 'Audit' });
    f.rendered.graph.find((n) => n['@type'] === 'WebPage')['@type'] = 'AboutPage';
    f.rendered.signals.schema.page_level_types = ['AboutPage', 'BlogPosting', 'Organization', 'Product', 'WebSite'];
    return f;
  };
  const U = 'https://naxonify.com/technical-seo/';
  const as = (f, page_type, sources = []) => { f.rendered.page_type = { confidence: 'high', reason: 'r', needs_review: false, manual_reason: null, wrong_types: [], ...page_type }; f.rendered.schema_sources = sources; return f; };
  const legal = { type: 'legal', recommended: ['WebPage'], wrong_types: ['AboutPage', 'Product'] };
  const plan = (f, ctx = {}) => planPageType(f, { issue: { rule_id: 'invalid_schema_type', context: ctx } });

  test('policy page: the page item becomes WebPage and the stray Product goes, in one all-or-nothing issue', () => {
    const r = plan(as(serviceFacts(), legal));
    assert.equal(r.status, 'auto_fix');
    assert.deepEqual(r.ops.map((o) => [o.op, o.node_id, o.to || o.types]), [['jsonld.remove_node', `${U}#product`, ['Product']], ['jsonld.set_type', `${U}#webpage`, 'WebPage']]);
  });
  test('the live page decides, not the audit label or its reported types', () => {
    const r = plan(as(serviceFacts(), { type: 'legal', recommended: ['WebPage'], wrong_types: [] }), { invalid_types: ['Product'], page_type: 'legal' });
    assert.equal(r.status, 'false_positive');
  });
  test('contact page: the EXISTING page item becomes ContactPage; no second page item', () => {
    const f = as(serviceFacts(), { type: 'contact', recommended: ['ContactPage'], wrong_types: ['Product'] });
    f.rendered.graph.find((n) => n['@id'] === `${U}#webpage`)['@type'] = 'WebPage';
    const r = plan(f);
    assert.deepEqual(r.ops.filter((o) => o.op === 'jsonld.set_type').map((o) => [o.node_id, o.from, o.to]), [[`${U}#webpage`, ['WebPage'], 'ContactPage']]);
    assert.deepEqual([...new Set(r.ops.map((o) => o.op))].sort(), ['jsonld.remove_node', 'jsonld.set_type']);
  });
  const SERVICE = { name: 'Technical SEO Services', service_type: 'Technical SEO', description: 'We fix the technical problems that keep pages out of search results.', area_served: [], question: null };
  const servicePage = (service = SERVICE, version = '1.14.0') => {
    const f = as(serviceFacts(), { type: 'service', recommended: ['WebPage', 'Service'], wrong_types: ['Product'] });
    Object.assign(f, { bridge_version: version });
    f.rendered.service = service;
    return f;
  };
  test('service page: the wrong node goes and one linked Service comes, in one issue', () => {
    const f = servicePage();
    const r = plan(f);
    assert.deepEqual([r.status, r.ops.map((o) => o.op)], ['auto_fix', ['jsonld.remove_node', 'jsonld.service_node']]);
    const op = r.ops[1];
    assert.deepEqual([op.node_id, op.page_node_id, op.create, Object.keys(op.fields)], [`${U}#service`, `${U}#webpage`, true, ['name', 'description', 'url', 'serviceType', 'provider']]);
    const checkedPlan = validatePlan(f, { issues: [{ key: 'invalid_schema_type', ...r }] }).issues[0];
    assert.deepEqual([checkedPlan.status, checkedPlan.validation.problems], ['auto_fix', []]);
  });
  test('service page: a value that is not on the page, or a field outside the list, fails the safety check', () => {
    for (const change of [(o) => { o.fields.name = 'Made up'; }, (o) => { o.fields.areaServed = 'Paris'; o.sources.areaServed = 'page.service.area_served'; }, (o) => { o.fields.offers = '10'; }, (o) => { o.fields.provider = { '@id': 'https://other.test/#org' }; }]) {
      const f = servicePage();
      const r = plan(f);
      change(r.ops[1]);
      assert.equal(validatePlan(f, { issues: [{ key: 'invalid_schema_type', ...r }] }).issues[0].status, 'manual_required');
    }
  });
  test('service page: an older plugin gets nothing at all, only "update the plugin"', () => {
    for (const v of ['1.13.0', null]) {
      const r = plan(servicePage(SERVICE, v));
      assert.deepEqual([r.status, r.ops.map((o) => o.code)], ['manual_required', ['plugin_update_required']]);
      assert.match(r.ops[0].text, /2\.2\.0/);
    }
  });
  test('service page: an unclear service is asked, the owner\'s own name is used when given', () => {
    const unclear = { ...SERVICE, question: 'name' };
    assert.equal(plan(servicePage(unclear)).ops[0].code, 'service_name_unclear');
    assert.equal(plan(servicePage(null)).ops[0].code, 'service_facts_missing');
    const f = servicePage(unclear);
    const r = plan(f, { service_name: 'Local SEO Services' });
    assert.deepEqual([r.ops[1].fields.name, r.ops[1].fields.serviceType, r.ops[1].sources.name], ['Local SEO Services', 'Local SEO', 'owner.service_name']);
    assert.equal(validatePlan(f, { issues: [{ key: 'invalid_schema_type', ...r }] }).issues[0].status, 'auto_fix');
    assert.equal(plan(f, { service_name: '<script>x' }).ops[0].code, 'service_name_unclear');
  });
  test('service page: an existing Service is completed; when none can be added, the wrong type still goes and the owner is told', () => {
    const mine = { '@type': 'Service', '@id': `${U}#schema-1`, name: 'My name' };
    const one = servicePage();
    one.rendered.graph.push(mine);
    assert.deepEqual([plan(one).status, plan(one).ops[0].code], ['manual_required', 'existing_service'], 'the owner decides first');
    const op = plan(one, { existing_service: 'complete' }).ops[1];
    assert.deepEqual([op.node_id, op.create, op.fields.name], [`${U}#schema-1`, false, undefined]);
    const two = servicePage();
    two.rendered.graph.push(mine, { ...mine, '@id': `${U}#schema-2` });
    const onlyRemoval = (f, says) => { const r = plan(f); assert.deepEqual([r.status, r.ops.map((o) => o.op)], ['auto_fix', ['jsonld.remove_node']]); assert.match(r.reasons.join(' '), says); };
    onlyRemoval(two, /more than one Service/);
    const twoPages = servicePage();
    twoPages.rendered.graph.push({ '@type': 'WebPage', '@id': `${U}#theme` });
    onlyRemoval(twoPages, /more than one page item/);
    onlyRemoval(servicePage({ ...SERVICE, description: null }), /no clear description/);
    onlyRemoval(servicePage({ ...SERVICE, description: null }, '1.13.0'), /no clear description/); // needs no newer plugin
    const taken = servicePage();
    taken.rendered.graph.find((n) => n['@id'] === `${U}#webpage`).mainEntity = [{ '@type': 'Question' }];
    onlyRemoval(taken, /other main content/);
  });
  test('needs review, blog list, shop, and a missing analyzer answer are never written, even with a chosen type', () => {
    for (const [pt, code] of [[{ ...legal, type: 'service', needs_review: true }, 'needs_review'], [{ ...legal, type: 'collection', manual_reason: 'blog_index' }, 'blog_index'], [{ ...legal, type: 'collection', manual_reason: 'shop_page' }, 'shop_page'], [{ type: null }, 'analyzer_outdated']]) {
      const r = plan(as(serviceFacts(), pt), { chosen_type: 'AboutPage' });
      assert.deepEqual([r.status, r.ops[0].code], ['manual_required', code]);
    }
  });
  test('needs review: prepared only when the owner confirmed it', () => {
    const f = as(serviceFacts(), { ...legal, type: 'generic', needs_review: true });
    const r = plan(f, { owner_confirmed: true });
    assert.deepEqual([r.status, r.ops[0].op], ['auto_fix', 'jsonld.remove_node']);
    assert.equal(validatePlan(f, { issues: [{ key: 'invalid_schema_type', ...r }] }).issues[0].status, 'auto_fix');
    assert.equal(plan(f, { owner_confirmed: 'yes' }).status, 'manual_required');
  });
  test('the owner can pick another page type; anything outside the list is ignored', () => {
    assert.equal(plan(as(serviceFacts(), legal), { chosen_type: 'CollectionPage' }).ops.at(-1).to, 'CollectionPage');
    assert.equal(plan(as(serviceFacts(), legal), { chosen_type: 'Product' }).ops.at(-1).to, 'WebPage');
  });
  test('one unsafe part stops the whole page: referenced node, or markup printed by the theme', () => {
    const f = as(serviceFacts(), legal);
    f.rendered.graph.find((n) => n['@type'] === 'BlogPosting').about = { '@id': `${U}#product` };
    assert.deepEqual(plan(f).ops.map((o) => o.code), ['node_referenced']);
    const theme = as(serviceFacts(), legal, [{ id: `${U}#product`, types: ['Product'], source: 'other' }]);
    assert.deepEqual(plan(theme).ops.map((o) => o.code), ['schema_source_not_overridable']);
  });
  test('no SEO plugin: the markup comes from somewhere Odito cannot override -> manual', () => {
    const f = withEnv(as(serviceFacts(), legal), { seo_plugin: 'none' });
    assert.deepEqual(plan(f).ops.map((o) => o.code), ['schema_source_not_overridable']);
  });
});

/** No SEO plugin and NOTHING on the page yet (no Article, no Person): the staging "none" case. */
function bareNoPluginFacts({ name = 'Jane Smith' } = {}) {
  const f = withEnv(goodAuthorFacts(), { seo_plugin: 'none' });
  f.rendered.graph = f.rendered.graph.filter((n) => !['BlogPosting', 'Person'].includes(n['@type']));
  Object.assign(f.authors[0], { display_name: name, existing_person_id: null, person_id: { value: 'https://naxonify.com/#/schema/person/abc123', stored: true } });
  if (name !== 'Jane Smith') f.rendered.signals.author_boxes = [];
  return f;
}
const PID = 'https://naxonify.com/#/schema/person/abc123';
const AUTHOR_ISSUES = ['article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo'].map((rule_id) => ({ rule_id }));

describe('no SEO plugin: the Person the Article points at', () => {
  test('nothing on the page: the Article issue creates the author Person (name + archive URL) before the Article', async () => {
    const r = byKey(await runEngine(bareNoPluginFacts(), { auditIssues: AUTHOR_ISSUES }));
    const art = r.article_schema;
    assert.equal(art.status, 'auto_fix');
    assert.deepEqual(art.ops.map((o) => [o.entity, o.create]), [['person', true], ['article', true]]);
    assert.deepEqual(art.ops[0].fields, { name: 'Jane Smith', url: 'https://naxonify.com/author/jane-smith/' });
    assert.equal(art.ops[0].node_id, PID);
    assert.deepEqual(art.ops[1].fields.author, { '@id': PID });
  });

  test('a Person that rule D or E creates always carries the real name', async () => {
    const f = bareNoPluginFacts();
    const d = await planExpertise(f, { issue: {} });
    assert.equal(d.status, 'auto_fix');
    assert.equal(d.ops[0].create, true);
    assert.equal(d.ops[0].fields.name, 'Jane Smith');
    assert.equal(d.ops[0].fields.jobTitle, 'SEO Lead');
    const e = await planPhoto(f, { issue: {} });
    const photo = e.ops.find((o) => o.op === 'schema_evidence.update');
    assert.deepEqual(Object.keys(photo.fields).sort(), ['image', 'name', 'url']);
  });

  test('after Odito created the Person (no Article points at it yet): found at the stored @id, nothing planned again', async () => {
    const f = bareNoPluginFacts();
    const a = f.authors[0];
    f.rendered.graph.push({ '@type': 'Person', '@id': PID, name: a.display_name, url: a.archive_url, jobTitle: a.job_title, knowsAbout: a.knows_about, description: a.bio, sameAs: a.same_as, image: a.avatar.url, worksFor: { '@id': 'https://naxonify.com/#organization' } });
    assert.equal((await planExpertise(f, { issue: {} })).status, 'false_positive');
    assert.equal((await planPhoto(f, { issue: {} })).status, 'false_positive');
    const art = byKey(await runEngine(f, { auditIssues: [{ rule_id: 'article_schema' }] })).article_schema;
    assert.deepEqual(art.ops.map((o) => o.entity), ['article'], 'the Person exists: only the Article is written');
  });

  test('placeholder author name: no Person and no Article are written; the owner is asked for a real name', async () => {
    const f = bareNoPluginFacts({ name: 'admin' });
    const r = byKey(await runEngine(f, { auditIssues: AUTHOR_ISSUES }));
    for (const key of ['article_schema', 'person_schema_linked']) {
      assert.equal(r[key].status, 'needs_input', key);
      assert.ok(!r[key].ops.some((o) => o.op === 'schema_evidence.update'), `${key}: no schema write`);
      assert.ok(r[key].ops.some((o) => o.op === 'author_meta.request' && o.fields.includes('display_name')), `${key}: asks for the name`);
    }
  });
});

describe('headings (F, G) across builders', () => {
  test('whole-level shift keeps the tree: H3,H4,H4,H3,H5 -> H2,H3,H3,H2,H3', () => {
    const items = [3, 4, 4, 3, 5].map((level, index) => ({ index, level }));
    assert.deepEqual([...shiftLevels(items, { base: 1 }).values()], [2, 3, 3, 2, 3]);
  });

  test('Classic: exact-match ops; a heading whose markup repeats makes the issue manual', () => {
    const f = outlineFacts({ builder: 'classic', headings: [[2, 'Intro'], [4, 'Detail'], [4, 'More']] });
    const r = planHeadingHierarchy(f, { issue: {} });
    assert.deepEqual(r.ops, [
      { op: 'heading.retag', adapter: 'classic_heading', post_id: 77, locator: { offset: 200, tag_html: '<h4>Detail</h4>' }, text: 'Detail', from: 4, to: 3 },
      { op: 'heading.retag', adapter: 'classic_heading', post_id: 77, locator: { offset: 300, tag_html: '<h4>More</h4>' }, text: 'More', from: 4, to: 3 },
    ]);
    const dup = outlineFacts({ builder: 'classic', headings: [[2, 'Intro'], [4, 'Same'], [4, 'Same']], classic: { 1: { occurrences: 2 }, 2: { occurrences: 2 } } });
    const d = planHeadingHierarchy(dup, { issue: {} });
    assert.equal(d.status, 'manual_required');
    assert.deepEqual(d.ops.map((o) => o.code), ['heading_not_unique', 'heading_not_unique']);
  });

  test('Divi: builder ops located by text and rendered index', () => {
    const f = outlineFacts({ builder: 'divi', headings: [[2, 'Services'], [4, 'SEO audits']] });
    const r = planHeadingHierarchy(f, { issue: {} });
    assert.deepEqual(r.ops, [{ op: 'builder.heading_level', adapter: 'divi_heading', post_id: 77, text: 'SEO audits', rendered_index: 2, from: 4, to: 3 }]);
  });

  test('Elementor (v1.1): manual_required', () => {
    const f = outlineFacts({ builder: 'gutenberg', headings: [[2, 'A'], [4, 'B']] });
    const e = withEnv(f, { builder: 'elementor' });
    assert.equal(planHeadingHierarchy(e, { issue: {} }).status, 'manual_required');
    assert.equal(planMultipleH1(withEnv(outlineFacts({ headings: [[1, 'Dup'], [2, 'A']] }), { builder: 'elementor' }), { issue: {} }).status, 'manual_required');
  });

  test('a rendered heading not stored in the post (synced pattern / shortcode) -> manual, no partial outline', () => {
    const f = outlineFacts({ headings: [[2, 'A'], [4, 'B']], extraRendered: [{ level: 3, text: 'From a pattern' }] });
    f.content.synced_patterns = 1;
    const r = planHeadingHierarchy(f, { issue: {} });
    assert.equal(r.status, 'manual_required');
    assert.match(r.ops[0].text, /synced pattern/);
  });

  test('theme headings in <main> outside the post body (comments, related posts) are ignored when the analyzer marks the post body', () => {
    const f = outlineFacts({ headings: [[2, 'A'], [4, 'B']], extraRendered: [{ level: 2, text: 'Comments' }, { level: 2, text: 'More posts' }] });
    const stored = new Set(['A', 'B']);
    f.rendered.signals.heading_outline = f.rendered.signals.heading_outline.map((h) => ({ ...h, in_post_content: h.region === 'content' && stored.has(h.text) }));
    const r = planHeadingHierarchy(f, { issue: {} });
    assert.equal(r.status, 'auto_fix', JSON.stringify(r.reasons));
    assert.deepEqual(r.ops.map((o) => [o.text, o.from, o.to]), [['B', 4, 3]]);
    // a shortcode heading INSIDE the post body still stops the plan
    f.rendered.signals.heading_outline.push({ index: 99, level: 3, text: 'From a shortcode', region: 'content', hidden: false, in_post_content: true });
    assert.equal(planHeadingHierarchy(f, { issue: {} }).status, 'manual_required');
  });

  test('heading inside a Custom HTML block, Bridge older than 1.13.0 -> manual, says which update makes it automatic', () => {
    const f = outlineFacts({ headings: [[2, 'A'], [4, 'Raw', { source: 'html_in_block', block_name: 'core/html', tag_html: '<h4>Raw</h4>', occurrences: 1 }]] });
    const r = planHeadingHierarchy(f, { issue: {} });
    assert.equal(r.status, 'manual_required');
    assert.equal(r.ops[0].code, 'heading_html_block_needs_update');
    // The card shows `text`: the explanation, never just the heading (naxonify /team showed "Meet our team" alone).
    assert.match(r.ops[0].text, /"Raw" is typed as HTML inside a Custom HTML block\. Update the Odito plugin so/);
    assert.equal(r.ops[0].heading, 'Raw');
    const other = outlineFacts({ headings: [[2, 'A'], [4, 'Raw', { source: 'html_in_block', block_name: 'acme/hero' }]] });
    assert.equal(planHeadingHierarchy(other, { issue: {} }).ops[0].code, 'heading_in_html_block', 'only core/html is edited: other blocks rebuild their HTML');
  });

  test('naxonify /team: the content H1 inside a Custom HTML block -> one retag by its exact markup, shown for approval with the CSS note', async () => {
    const html = (lvl, text) => ({ source: 'html_in_block', block_name: 'core/html', block_path: [0], tag_html: `<h${lvl}>${text}</h${lvl}>`, occurrences: 1 });
    const f = withEnv(outlineFacts({ headings: [[1, 'Meet our team', html(1, 'Meet our team')], [2, 'People who care about the work.', html(2, 'People who care about the work.')]] }), { adapters: ['gutenberg_heading', 'gutenberg_html_heading'] });
    const r = byKey(await runEngine(f, { auditIssues: [{ rule_id: 'multiple_h1_tags' }] }));
    const h1 = r.multiple_h1_tags;
    assert.equal(h1.status, 'approval_required', JSON.stringify(h1.reasons));
    assert.equal(h1.approval.reason, 'html_block_heading');
    assert.deepEqual(h1.ops.map((o) => [o.op, o.adapter, o.locator, o.from, o.to]), [['heading.retag', 'gutenberg_heading', { block_path: [0], tag_html: '<h1>Meet our team</h1>' }, 1, 2]]);
    assert.match(h1.notes.join(' '), /Custom HTML block.*CSS styles the old tag/);
    const twice = withEnv(outlineFacts({ headings: [[1, 'Dup', { ...html(1, 'Dup'), occurrences: 2 }], [2, 'B']] }), { adapters: ['gutenberg_heading', 'gutenberg_html_heading'] });
    assert.equal(planMultipleH1(twice, { issue: {} }).ops[0].code, 'heading_not_unique');
  });

  test('naxonify home: empty saved content, the theme template prints H2 -> H4 -> manual with the heading, never "no changes"', () => {
    const f = outlineFacts({ builder: 'classic', headings: [], templateH1: false, extraRendered: [
      { level: 1, text: 'AI Digital Marketing Agency' }, { level: 2, text: 'Your Logo. Your Domain.' }, { level: 4, text: 'AEO Score' }, { level: 2, text: 'Signed client' },
    ] });
    const r = planHeadingHierarchy(f, { issue: {} });
    assert.equal(r.status, 'manual_required', JSON.stringify(r.reasons));
    assert.equal(r.ops[0].code, 'heading_in_template');
    assert.match(r.ops[0].text, /H2 → H4.*theme's page template.*"AEO Score" \(H4 right after an H2: make it H3\)/);
    // A clean live page with an empty saved content stays a false positive.
    const clean = outlineFacts({ builder: 'classic', headings: [], templateH1: false, extraRendered: [{ level: 1, text: 'A' }, { level: 2, text: 'B' }, { level: 3, text: 'C' }] });
    assert.equal(planHeadingHierarchy(clean, { issue: {} }).status, 'false_positive');
  });

  test('F then G: content H1 under a theme H1 becomes H2, and G does not touch it again', async () => {
    const f = outlineFacts({ headings: [[1, 'Big intro'], [3, 'Point'], [4, 'Sub']] });
    const r = byKey(await runEngine(f, { auditIssues: [{ rule_id: 'multiple_h1_tags' }, { rule_id: 'heading_hierarchy_skipped' }] }));
    assert.deepEqual(retags(r.multiple_h1_tags.ops), [['Big intro', 1, 2]]);
    assert.deepEqual(retags(r.heading_hierarchy_skipped.ops), []);
    assert.equal(r.heading_hierarchy_skipped.status, 'false_positive');
    const g = outlineFacts({ headings: [[1, 'Big intro'], [4, 'Point']] });
    const r2 = byKey(await runEngine(g, { auditIssues: [{ rule_id: 'multiple_h1_tags' }, { rule_id: 'heading_hierarchy_skipped' }] }));
    assert.deepEqual(retags(r2.heading_hierarchy_skipped.ops), [['Point', 4, 3]]);
    assert.deepEqual(r2.heading_hierarchy_skipped.depends_on, ['multiple_h1_tags']);
  });

  test('naxonify /team: WordPress shows "Let\'s" as "Let’s" -> still the same heading; the content H1 under the theme H1 -> H2', () => {
    const f = outlineFacts({ headings: [[1, 'Meet our team'], [2, 'People who care about the work.'], [2, "Let's talk about your next move."]] });
    // What the live page shows: wptexturize() curls the apostrophe, &nbsp; and an en dash elsewhere.
    f.rendered.signals.heading_outline = f.rendered.signals.heading_outline.map((h) => ({ ...h, text: h.text.replace("'", '’').replace('the work.', 'the\u00A0work.') }));
    const r = planMultipleH1(f, { issue: {} });
    assert.equal(r.status, 'auto_fix', JSON.stringify(r.reasons));
    assert.deepEqual(retags(r.ops), [['Meet our team', 1, 2]]);
    assert.equal(headingKey('A &amp; B &#8211; C&#8230;'), headingKey('a & b – c…'));
  });

  test('two content H1 and no theme H1: first kept, second -> H2', () => {
    const f = outlineFacts({ templateH1: false, headings: [[1, 'Title'], [2, 'A'], [1, 'Again']] });
    assert.deepEqual(retags(planMultipleH1(f, { issue: {} }).ops), [['Again', 1, 2]]);
  });

  test('theme header prints several H1s -> manual (theme-header H1 is v1.1)', () => {
    const f = outlineFacts({ headings: [[2, 'A']] });
    f.rendered.signals.heading_outline.unshift({ index: 99, level: 1, text: 'Logo', region: 'header', hidden: false });
    const r = planMultipleH1(f, { issue: {} });
    assert.equal(r.status, 'manual_required');
    assert.equal(r.ops[0].code, 'theme_header_h1');
  });

  test('a header H1 plus the theme title H1 in <main> are two theme H1s -> manual; the title alone is one H1', () => {
    const one = outlineFacts({ templateH1: false, contentH1Title: true, headings: [[2, 'A']] });
    assert.equal(planMultipleH1(one, { issue: {} }).status, 'false_positive');
    const two = outlineFacts({ templateH1: false, contentH1Title: true, headings: [[2, 'A']] });
    two.rendered.signals.heading_outline.unshift({ index: 99, level: 1, text: 'Site name', region: 'header', hidden: false });
    const r = planMultipleH1(two, { issue: {} });
    assert.equal(r.status, 'manual_required');
    assert.equal(r.ops[0].code, 'theme_header_h1');
    assert.match(r.ops[0].text, /The theme prints 2 H1 headings/);
  });

  test('template heading skips are a separate low issue, always manual', async () => {
    const r = byKey(await runEngine(naxonifyFacts(), { auditIssues: [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy.template', issue_message: 'Heading hierarchy errors in site template: footer: from H2 → H4' }] }));
    assert.equal(r.heading_hierarchy_template.status, 'manual_required');
    assert.equal(r.heading_hierarchy_template.severity, 'low');
    assert.equal(r.heading_hierarchy_skipped, undefined);
  });
});

describe('engine contract', () => {
  test('only rules the audit reported run (Python detects, Node fixes)', async () => {
    const r = await runEngine(naxonifyFacts(), { auditIssues: [{ rule_id: 'article_schema', severity: 'high', dedup_key: 'k1' }, { rule_id: 'unrelated_rule' }] });
    assert.deepEqual(r.issues.map((i) => [i.key, i.status, i.severity, i.audit_issue.dedup_key]), [['article_schema', 'false_positive', 'high', 'k1']]);
  });

  test('every op the engine emits on every fixture passes the shape check', async () => {
    const all = [naxonifyFacts(), naxonifyFacts({ gravatarExists: false }), goodAuthorFacts(), withEnv(naxonifyFacts(), { seo_plugin: 'none' }),
      outlineFacts({ builder: 'classic', headings: [[1, 'X'], [3, 'Y']] }), outlineFacts({ builder: 'divi', headings: [[2, 'A'], [5, 'B']] })];
    for (const f of all) {
      const r = await runEngine(f, { all: true });
      for (const i of r.issues) for (const op of i.ops) assert.deepEqual(opProblems(op), [], `${i.key}: ${JSON.stringify(op)}`);
      assert.deepEqual(r.issues.map((i) => i.key), RULE_ORDER);
    }
  });

  test('a malformed op is dropped and the issue falls back to manual', () => {
    assert.ok(opProblems({ op: 'jsonld.set_type', node_id: 'x', from: ['A'], to: 'not a type' }).length);
    assert.ok(opProblems({ op: 'schema_evidence.update', entity: 'person', node_id: 'x', fields: { name: 'A' }, sources: { name: 's' } }).some((p) => /author_user_id/.test(p)));
    assert.equal(OP_TYPES.length, 9);
  });
});

describe('helpers', () => {
  test('dates: local wall time + IANA zone (DST aware); drift of a wrong date_gmt', () => {
    assert.equal(localToIso('2026-12-09 06:10:22', { timezoneString: 'America/New_York' }), '2026-12-09T06:10:22-05:00');
    assert.equal(localToIso('2026-07-09 06:10:22', { timezoneString: 'America/New_York' }), '2026-07-09T06:10:22-04:00');
    assert.equal(localToIso('2026-07-09 06:10:22', { gmtOffset: 5.5 }), '2026-07-09T06:10:22+05:30');
    assert.equal(gmtDriftMinutes('2026-12-09 06:10:22', '2026-12-09 06:10:22', { timezoneString: 'America/New_York' }), 300);
    assert.equal(gmtDriftMinutes('2026-12-09 07:14:11', '2026-12-09 12:14:11', { timezoneString: 'America/New_York' }), 0);
  });
  test('author names: code lists first', () => {
    const c = (display_name, user_login = 'x') => classifyAuthorName({ display_name, user_login }, ['Naxonify']);
    assert.deepEqual([c('admin'), c('Naxonify'), c('me@x.com'), c('Acme Agency'), c('Jane Smith'), c('Jane'), c('jsmith', 'jsmith')],
      ['placeholder', 'site_name', 'email', 'organization', 'person', 'unsure', 'placeholder']);
  });
  test('sameImage ignores Gravatar size parameters', () => {
    assert.ok(sameImage('https://secure.gravatar.com/avatar/abcdefabcdefabcdefabcdefabcdefab?s=96&d=mm', 'https://secure.gravatar.com/avatar/abcdefabcdefabcdefabcdefabcdefab?s=512&d=404'));
  });
});

describe('judgments (Haiku 5.5 only, off by default)', () => {
  test('disabled by default: no call, null answers, but a dry-run record of what Haiku would decide', async () => {
    const logged = [];
    const j = createJudgments({ env: {}, log: (m, c) => logged.push([m, c]), ctx: { projectId: 'p1' } });
    assert.equal(j.enabled, false);
    assert.equal(await j.authorName({ name: 'Sam', siteNames: ['Naxonify'] }), null);
    assert.deepEqual(j.dryRunLog, [{ judgment: 'authorName', model: 'claude-haiku-5-5', input: { name: 'Sam', siteNames: ['Naxonify'] }, decided_by: 'code', fallback: 'treated as a person name (the same as the python audit rule)' }]);
    assert.match(logged[0][0], /dry run/);
    assert.equal(logged[0][1].projectId, 'p1');
  });

  test('dry-run log is internal: recorded on the judgments object, never in the engine output', async () => {
    const f = goodAuthorFacts();
    f.authors[0].display_name = 'Jane';
    f.authors[0].knows_about = [];
    f.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/author/jane-smith/').knowsAbout = [];
    const logged = [];
    const judgments = createJudgments({ env: {}, log: (m, c) => logged.push(c) });
    const r = await runEngine(f, { auditIssues: [{ rule_id: 'author_name_bio' }, { rule_id: 'person_schema_linked' }], judgments });
    assert.deepEqual(judgments.dryRunLog.map((e) => [e.judgment, e.input.name || e.input.title]), [['authorName', 'Jane'], ['knowsAbout', 'Technical SEO Made Simple: 10 Fixes That Help Google Rank You']]);
    assert.equal(logged.length, 2);
    assert.equal(JSON.stringify(r).includes('dry'), false);
    assert.equal(JSON.stringify(r).includes('claude-haiku'), false);
  });

  test('enabled: haiku model, answers parsed, bad output -> null', async () => {
    const sent = [];
    const call = async (body) => { sent.push(body); return { content: [{ type: 'text', text: body.system.includes('classify') ? '{"kind":"organization"}' : 'not json' }] }; };
    const j = createJudgments({ env: { AUTHOR_FIX_LLM_ENABLED: 'true' }, call });
    assert.equal(await j.authorName({ name: 'Seoteam', siteNames: ['Naxonify'] }), 'organization');
    assert.equal(await j.knowsAbout({ title: 'T', headings: ['a'] }), null);
    assert.ok(sent.every((b) => b.model === 'claude-haiku-5-5'));
  });

  test('a one-word name the judgment calls an organization is asked about, not published', async () => {
    const f = goodAuthorFacts();
    f.authors[0].display_name = 'Seoteamx';
    f.rendered.signals.author_boxes[0].name = 'Seoteamx';
    const r = await planAuthor(f, { issue: {}, judgments: { authorName: async () => 'organization' } });
    assert.deepEqual(r.ops.find((o) => o.op === 'author_meta.request').fields, ['display_name']);
    assert.ok(!r.ops.some((o) => o.op === 'schema_evidence.update'));
  });
});

test('fixtures are not shared mutable state', () => {
  const a = naxonifyFacts(); a.authors[0].display_name = 'changed';
  assert.equal(naxonifyFacts().authors[0].display_name, 'admin');
  assert.equal(clone({ x: 1 }).x, 1);
});

describe('cross-check with the python audit rule (shared fixture, Python detects / Node fixes)', async () => {
  const { spawnSync } = await import('node:child_process');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const pyRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../python_workers');
  const py = spawnSync('python', ['-c', 'import bs4'], { cwd: pyRoot });
  const runPy = (signals) => {
    const code = 'import json,sys\nfrom scraper.workers.seo.page_analysis.rules.structure_checks import check_heading_hierarchy\n'
      + 'print(json.dumps(check_heading_hierarchy(json.loads(sys.stdin.read())), ensure_ascii=True))';
    const r = spawnSync('python', ['-W', 'ignore', '-c', code], { cwd: pyRoot, input: JSON.stringify(signals), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  };

  test('naxonify: python flags H1 -> H3 before, and passes the outline after the planned ops', { skip: py.status !== 0 && 'python not available' }, async () => {
    const facts = naxonifyFacts();
    const before = runPy(facts.rendered.signals);
    assert.deepEqual(before.content_errors, ['from H1 → H3 (H2 missing)']);
    const r = byKey(await runEngine(facts, { auditIssues: [{ rule_id: 'heading_hierarchy_skipped' }] }));
    const to = new Map(r.heading_hierarchy_skipped.ops.map((o) => [o.text, o.to]));
    const after = clone(facts.rendered.signals);
    after.heading_outline = after.heading_outline.map((h) => (h.region === 'content' && to.has(h.text) ? { ...h, level: to.get(h.text) } : h));
    const res = runPy(after);
    assert.deepEqual(res.content_errors, [], JSON.stringify(res.content_sequence));
  });
});

describe('person_schema_linked plans a write only when the auditor\'s rule will pass on the result', () => {
  // python eeat_rules.PersonSchemaLinkedRule: the Person needs worksFor, sameAs or url, and jobTitle or description.
  // A write that leaves one of those missing would fail reverify and be rolled back, so the missing fact is asked for.
  const noRole = () => {
    const f = goodAuthorFacts();
    const p = f.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/author/jane-smith/');
    delete p.jobTitle; delete p.worksFor;
    return f;
  };

  test('the author is not confirmed as working for the site -> ask for it (needs_input), apply writes nothing', async () => {
    const f = noRole();
    f.authors[0].works_for_site = false;
    const r = await planExpertise(f, { issue: {} });
    assert.equal(r.status, 'needs_input');
    assert.deepEqual(r.ops.find((o) => o.op === 'author_meta.request').fields, ['works_for_site']);
    assert.match(r.reasons[0], /worksFor/);
  });

  test('confirmed: worksFor points at the plain Organization node (not Rank Math\'s Person+Organization site entity)', async () => {
    const r = await planExpertise(noRole(), { issue: {} });
    assert.equal(r.status, 'auto_fix');
    assert.deepEqual(r.ops[0].fields, { jobTitle: 'SEO Lead', worksFor: { '@id': 'https://naxonify.com/#organization' } });
  });

  test('only Rank Math\'s ["Person","Organization"] site entity on the page -> worksFor points at it', async () => {
    const f = noRole();
    f.rendered.graph = f.rendered.graph.filter((n) => n['@id'] !== 'https://naxonify.com/#organization');
    const r = await planExpertise(f, { issue: {} });
    assert.deepEqual(r.ops[0].fields.worksFor, { '@id': 'https://naxonify.com/#person' });
  });

  test('confirmed but no Organization on the page -> manual (set up the Organization schema first)', async () => {
    const f = noRole();
    f.rendered.graph = f.rendered.graph.filter((n) => ![].concat(n['@type']).includes('Organization'));
    const r = await planExpertise(f, { issue: {} });
    assert.equal(r.status, 'manual_required');
    assert.equal(r.ops[0].code, 'no_organization_schema');
    assert.ok(!r.ops.some((o) => o.op === 'schema_evidence.update'));
  });

  test('a new Person with no profile links and no indexable archive url -> sameAs becomes a real gap', async () => {
    const f = bareNoPluginFacts();
    Object.assign(f.authors[0], { same_as: [], archive: { ok: true, indexable: false, robots: 'noindex', error: null } });
    const r = await planExpertise(f, { issue: {} });
    assert.equal(r.status, 'needs_input');
    assert.ok(r.ops.find((o) => o.op === 'author_meta.request').fields.includes('same_as'));
    // with an indexable archive the Person gets its url, and sameAs stays optional
    const ok = bareNoPluginFacts();
    ok.authors[0].same_as = [];
    const r2 = await planExpertise(ok, { issue: {} });
    assert.equal(r2.status, 'auto_fix');
    assert.equal(r2.ops.find((o) => o.op === 'schema_evidence.update').fields.url, 'https://naxonify.com/author/jane-smith/');
  });
});

describe('outside the v1 setup: steps only, nothing written, requested or offered', () => {
  const steps = (i) => i.ops.map((o) => [o.op, o.code]);
  test('AIOSEO + block editor: heading and author issues become plain manual steps', async () => {
    const f = withEnv(outlineFacts({ builder: 'gutenberg', headings: [[2, 'Why it matters'], [4, 'Robots rules']] }), { seo_plugin: 'aioseo' });
    const r = byKey(await runEngine(f, { auditIssues: [{ rule_id: 'heading_hierarchy_skipped' }] }));
    const g = r.heading_hierarchy_skipped;
    assert.equal(g.status, 'manual_required');
    assert.deepEqual(steps(g), [['manual.instruction', 'setup_not_supported']]);
    assert.equal(g.ops[0].text, 'Change the heading "Robots rules" from H4 to H3 in the WordPress editor.');
    assert.match(g.reasons[0], /This page uses All in One SEO\. In this version Odito changes pages only on sites with Rank Math, Yoast or no SEO plugin/);
  });
  test('Elementor + Rank Math: schema and author steps name the right tool; no offer, no profile request', async () => {
    const f = withEnv(naxonifyFacts(), { builder: 'elementor' });
    const r = await runEngine(f, { auditIssues: AUTHOR_ISSUES.concat([{ rule_id: 'heading_hierarchy_skipped' }]) });
    for (const i of r.issues) {
      assert.ok(['manual_required', 'pass', 'false_positive', 'not_applicable'].includes(i.status), `${i.key}: ${i.status}`);
      assert.ok(i.ops.every((o) => o.op === 'manual.instruction'), i.key);
      assert.equal(i.approval, undefined);
    }
    const all = r.issues.flatMap((i) => i.ops.map((o) => o.text)).join(' | ');
    assert.match(all, /in Elementor\b/);
    assert.doesNotMatch(all, /in elementor/);
    assert.match(all, /Users → Profile/);
    assert.ok(r.issues.some((i) => i.reasons[0]?.startsWith('This page uses Elementor.')));
  });
  test('SEOPress / AIOSEO: issues the rules already mark manual carry no offer or request, and every one says why', async () => {
    for (const plugin of ['seopress', 'aioseo']) {
      const f = withEnv(naxonifyFacts(), { seo_plugin: plugin });
      const r = await runEngine(f, { auditIssues: AUTHOR_ISSUES.concat([{ rule_id: 'heading_hierarchy_skipped' }, { rule_id: 'article_schema' }]) });
      const label = plugin === 'seopress' ? 'SEOPress' : 'All in One SEO';
      for (const i of r.issues) {
        assert.ok(['manual_required', 'pass', 'false_positive', 'not_applicable'].includes(i.status), `${plugin} ${i.key}: ${i.status}`);
        assert.ok(i.ops.every((o) => o.op === 'manual.instruction' && typeof o.text === 'string' && o.text.length > 20), `${plugin} ${i.key}: ${JSON.stringify(i.ops)}`);
        if (i.status === 'manual_required') {
          assert.ok(i.ops.length > 0, `${plugin} ${i.key} has steps`);
          assert.ok(i.reasons.some((x) => x.startsWith(`This page uses ${label}.`)), `${plugin} ${i.key}: ${JSON.stringify(i.reasons)}`);
          assert.equal(i.reasons.filter((x) => x.startsWith('This page uses')).length, 1, `${plugin} ${i.key}: the reason is given once`);
        }
      }
    }
  });
  test('a supported setup is unchanged by the scope rule', async () => {
    const f = outlineFacts({ builder: 'gutenberg', headings: [[2, 'A'], [4, 'B']] });
    const r = byKey(await runEngine(f, { auditIssues: [{ rule_id: 'heading_hierarchy_skipped' }] }));
    assert.equal(r.heading_hierarchy_skipped.status, 'auto_fix');
  });
});

import { isArticlePage as isArticlePageGate } from './factsHelpers.js';
test('article page: WordPress post type wins over SEO-plugin Article schema on every page', () => {
  const article = { structured_data: { graph: [{ '@type': 'Article', '@id': 'https://x.test/#richSnippet' }] } };
  assert.equal(isArticlePageGate({ page: { post_type: 'post' } }), true);
  assert.equal(isArticlePageGate({ page: { post_type: 'page' }, ...article }), false);
  assert.equal(isArticlePageGate({ page: { post_type: 'product' }, ...article }), false);
});
