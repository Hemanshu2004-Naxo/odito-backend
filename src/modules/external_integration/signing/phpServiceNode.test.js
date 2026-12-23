/**
 * The plugin's own PHP (class-schema-overrides.php) with a Rank Math shaped and a Yoast shaped graph: the "create Service
 * node" change of a service page. WordPress is stubbed; the class is the shipped file.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PHP, skipWithoutPhp } from '../../../testing/localPhp.js';
import { getLeadCaptureSourceDir } from '../service/leadCapturePackage.js';
import { applySchemaOps } from '../../author_schema_fix/validator.js';

const skip = skipWithoutPhp(import.meta.filename);
const FILE = path.join(getLeadCaptureSourceDir(), 'includes/seo/class-schema-overrides.php').replaceAll('\\', '/');
const SITE = 'https://any.test';
const U = `${SITE}/seo/`;

const HARNESS = `<?php
define('ABSPATH', '/');
class WP_Post { public $ID = 7; public $post_author = 0; }
function is_singular() { return true; }
function get_queried_object() { static $p; return $p ?: $p = new WP_Post(); }
function apply_filters($n, $v) { return $v; }
function get_permalink($p) { return '${U}'; }
function untrailingslashit($s) { return rtrim($s, '/'); }
function wp_parse_url($u, $c = -1) { return parse_url($u, $c); }
function wp_check_invalid_utf8($s, $strip = false) { return $s; }
function wp_json_encode($v, $f = 0) { return json_encode($v, $f); }
function get_post_meta($id, $k, $s) { return $GLOBALS['meta']; }
if (!function_exists('mb_strlen')) { function mb_strlen($s) { return strlen($s); } }
require '${FILE}';
$in = json_decode(stream_get_contents(STDIN), true);
$clean = Odito\\SeoBridge\\Schema_Overrides::validate_post_ops($in['ops']);
$GLOBALS['meta'] = null === $clean ? '' : json_encode(array('v' => 1, 'issues' => array('invalid_schema_type' => array('ops' => $clean))));
$out = 'yoast' === $in['plugin'] ? Odito\\SeoBridge\\Schema_Overrides::filter_yoast($in['graph']) : Odito\\SeoBridge\\Schema_Overrides::filter_rank_math($in['graph']);
ob_start(); Odito\\SeoBridge\\Schema_Overrides::render_own_graph(); $own = ob_get_clean();
echo json_encode(array('valid' => null !== $clean, 'graph' => $out, 'own' => $own));
`;
function run(plugin, graph, ops) {
  const r = spawnSync(PHP, ['-r', HARNESS.replace('<?php', '')], { input: JSON.stringify({ plugin, graph, ops }), encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}

const org = { '@type': 'Organization', '@id': `${SITE}/#organization`, name: 'Any' };
const website = { '@type': 'WebSite', '@id': `${SITE}/#website`, publisher: { '@id': org['@id'] } };
const webpage = { '@type': 'WebPage', '@id': `${U}#webpage`, url: U, isPartOf: { '@id': website['@id'] } };
const crumbs = { '@type': 'BreadcrumbList', '@id': `${U}#breadcrumb` };
// Rank Math's own page schema has no @id yet when Odito's filter runs; Yoast's nodes all have one
const rankMath = (extra = {}) => ({ publisher: org, WebSite: website, BreadcrumbList: crumbs, WebPage: webpage, richSnippet: { '@type': 'Article', headline: 'SEO', isPrimary: true }, ...extra });
const yoast = (extra = []) => [{ '@type': 'Article', '@id': `${U}#article`, headline: 'SEO', isPartOf: { '@id': webpage['@id'] } }, webpage, crumbs, website, org, ...extra];
const fields = { name: 'SEO Services', description: 'We help businesses grow with search engine optimisation work.', url: U, serviceType: 'SEO', provider: { '@id': org['@id'] } };
const service = (over = {}) => ({ op: 'jsonld.service_node', node_id: `${U}#service`, page_node_id: webpage['@id'], create: true, fields, ...over });
const remove = (id) => ({ op: 'jsonld.remove_node', node_id: `${U}${id}`, types: ['Article'] });
const values = (g) => Object.values(g);
const services = (g) => values(g).filter((n) => [].concat(n['@type']).includes('Service'));

describe('plugin: one Service node on a service page', { skip }, () => {
  for (const [plugin, graph, article] of [['rank_math', rankMath(), '#richSnippet'], ['yoast', yoast(), '#article']]) {
    test(`${plugin}: Article gone, one linked Service, page item and every other node kept`, () => {
      const r = run(plugin, graph, [remove(article), service()]);
      assert.equal(r.valid, true);
      assert.deepEqual(services(r.graph), [{ '@type': 'Service', '@id': `${U}#service`, ...fields }]);
      assert.ok(!values(r.graph).some((n) => n['@type'] === 'Article'));
      assert.deepEqual(values(r.graph).find((n) => n['@type'] === 'WebPage'), { ...webpage, mainEntity: { '@id': `${U}#service` } });
      for (const n of [org, website, crumbs]) assert.deepEqual(values(r.graph).find((x) => x['@id'] === n['@id']), n);
      assert.equal(r.own, '', 'nothing is printed a second time');
    });
    test(`${plugin}: undo = no stored change = exactly the original graph`, () => {
      assert.deepEqual(run(plugin, graph, []).graph, graph);
    });
  }

  test('an existing Service keeps its own values, gets the missing ones, and stays the only one', () => {
    const mine = { '@type': 'Service', name: 'My SEO', description: '', offers: { price: '10' } };
    const r = run('rank_math', rankMath({ 'schema-9': mine }), [remove('#richSnippet'), service({ node_id: `${U}#schema-9`, create: false })]);
    assert.deepEqual(services(r.graph), [{ ...mine, ...fields, name: 'My SEO' }]);
    assert.deepEqual(r.graph.WebPage.mainEntity, { '@id': `${U}#schema-9` });
  });
  test('a Service that appeared after the approval: no second one is added', () => {
    const r = run('yoast', yoast([{ '@type': 'Service', '@id': `${U}#mine`, name: 'Mine' }]), [service()]);
    assert.deepEqual(services(r.graph).map((n) => n['@id']), [`${U}#mine`]);
  });
  test('a page item with another main entity, or no page item: left alone', () => {
    const other = { ...webpage, mainEntity: { '@id': `${U}#faq` } };
    assert.deepEqual(run('rank_math', rankMath({ WebPage: other }), [service()]).graph.WebPage, other);
    const { WebPage, ...none } = rankMath();
    assert.deepEqual(run('rank_math', none, [service()]).graph, none);
  });

  test('prices, ratings, markup, an inline provider or an incomplete Service are refused as a whole', () => {
    for (const [label, bad] of Object.entries({
      offers: { ...fields, offers: 'x' }, rating: { ...fields, aggregateRating: '5' }, phone: { ...fields, telephone: '1' },
      markup: { ...fields, name: '<b>x</b>' }, 'inline provider': { ...fields, provider: 'Any' }, 'a reference as name': { ...fields, name: { '@id': U } }, 'no description': { name: 'x', url: U, provider: fields.provider },
    })) assert.equal(run('yoast', yoast(), [remove('#article'), service({ fields: bad })]).valid, false, label);
    assert.equal(run('yoast', yoast(), [service({ page_node_id: 'javascript:x' })]).valid, false);
    assert.equal(run('yoast', yoast(), [service({ fields: { ...fields, areaServed: ['Houston', 'United States'] } })]).valid, true);
  });

  test('the preview (Node) and the plugin (PHP) give the same graph', () => {
    const g = yoast();
    const ops = [remove('#article'), service({ fields: { ...fields, areaServed: 'Houston' } })];
    assert.deepEqual(applySchemaOps(g, ops).graph, run('yoast', g, ops).graph);
  });
});
