/** Ready schema to paste: only facts of the page, valid JSON, and the wrong type is switched off first. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pasteSchemaOf, pasteStepsOf } from './pasteSchema.js';

const URL = 'https://any.test/a/';
const nodes = (code) => JSON.parse(code.replace(/^<script type="application\/ld\+json">|<\/script>$/g, ''))['@graph'];
const service = { name: 'SEO Services', service_type: 'SEO', description: 'We help.', area_served: [], question: null };
const serviceType = { type: 'service', recommended: ['WebPage', 'Service'] };

test('a page without any schema still gets a complete item from its address and title', () => {
  assert.deepEqual(nodes(pasteSchemaOf({ url: URL, title: 'Our blog', pageType: { type: 'collection', recommended: ['CollectionPage'] } })),
    [{ '@type': 'CollectionPage', '@id': `${URL}#webpage`, url: URL, name: 'Our blog' }]);
});
test('unknown values are left out, never guessed', () => {
  const [, s] = nodes(pasteSchemaOf({ url: URL, title: 'T', pageType: serviceType, service: { ...service, description: null } }));
  assert.deepEqual(s, { '@type': 'Service', '@id': `${URL}#service`, name: 'SEO Services', url: URL, serviceType: 'SEO' });
  assert.equal(nodes(pasteSchemaOf({ url: URL, title: 'T', pageType: serviceType, service: { ...service, question: 'name' } })).length, 1);
});
test('an existing Service or article is not repeated, and other main content is not overwritten', () => {
  const pageNode = { '@type': 'WebPage', '@id': `${URL}#webpage`, url: URL, name: 'A &amp; B', mainEntity: { '@id': '#x' } };
  assert.equal(nodes(pasteSchemaOf({ graph: [pageNode, { '@type': 'Service' }], pageNode, pageType: serviceType, service })).length, 1);
  const [p] = nodes(pasteSchemaOf({ graph: [pageNode], pageNode, pageType: serviceType, service }));
  assert.deepEqual([p.name, p.mainEntity], ['A & B', undefined]);
  assert.equal(nodes(pasteSchemaOf({ graph: [pageNode, { '@type': 'Article' }], pageNode, pageType: { type: 'article', recommended: ['BlogPosting'] } })).length, 1);
});
test('page text cannot break out of the script', () => {
  const code = pasteSchemaOf({ url: URL, title: '</script><img onerror=x>', pageType: { type: 'generic', recommended: ['WebPage'] } });
  assert.equal(code.match(/<\/script>/g).length, 1);
  assert.equal(nodes(code)[0].name, '</script><img onerror=x>');
});
test('steps start with switching off the wrong type, in the plugin that prints it', () => {
  assert.match(pasteStepsOf({ wrong: ['Article'], source: 'rank_math' })[0], /Rank Math/);
  assert.match(pasteStepsOf({ wrong: ['Article'], source: 'yoast' })[0], /Yoast SEO/);
  assert.match(pasteStepsOf({ wrong: ['Article'], source: 'other' })[0], /plugin or theme/);
  assert.match(pasteStepsOf({ wrong: [] })[0], /Copy the code/);
});
