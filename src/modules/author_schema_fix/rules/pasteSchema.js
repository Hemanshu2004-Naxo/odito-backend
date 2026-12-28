/**
 * Ready schema for the owner to paste (rules/pageType.js decides what the page is): every checked page that needs a change
 * gets one, also when the Odito plugin cannot make that change itself. So no page ends without an answer.
 *
 * Only facts of the page: its own page item, title, H1, Organization reference and python's service facts. Whatever is not
 * known is left out, never made up. It holds only the page item (and its Service / BlogPosting item), so nothing the SEO
 * plugin already prints is duplicated; the page item keeps the plugin's @id, so both describe the same thing.
 * The steps are fixed wording and always start with switching off the wrong type: a paste alone would leave both.
 */
import { typesOf } from '../../schema-evidence/shared/schemaGraph.js';
import { WEBPAGE_TYPES } from './factsHelpers.js';
import { cleanServiceName, decodeText, organizationOf, servicePageUrl } from './serviceNode.js';

const MAX = 30_000;
const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => !isEmpty(v)));
const refOf = (v) => (v?.['@id'] ? { '@id': v['@id'] } : null);

/** @returns {string|null} a complete <script> block */
export function pasteSchemaOf({ graph = [], pageNode = null, pageType, url = null, title = null, h1 = null, service = null, serviceName = null, canonical = null }) {
  const own = pageNode ? servicePageUrl(pageNode, canonical) : canonical || '';
  if (own === null) return null; // canonical link and schema name different addresses: the owner has to settle that first
  const pageUrl = /^https?:\/\//i.test(own) ? own : url;
  if (!pageType?.type || !pageUrl) return null;
  const recommended = pageType.recommended || [];
  const has = (t) => graph.some((n) => typesOf(n).includes(t));
  const org = organizationOf(graph);
  const pageId = pageNode?.['@id'] || `${pageUrl}#webpage`;
  const page = compact({
    '@type': recommended.find((t) => WEBPAGE_TYPES.has(t)) || 'WebPage', '@id': pageId, url: pageUrl,
    name: decodeText(typeof pageNode?.name === 'string' ? pageNode.name : title || h1), isPartOf: refOf(pageNode?.isPartOf),
  });
  const nodes = [page];
  const free = isEmpty(pageNode?.mainEntity); // the page item may already name its main content

  if (recommended.includes('Service') && !has('Service')) {
    const typed = cleanServiceName(serviceName);
    const name = typed || (service && service.question !== 'name' ? cleanServiceName(service.name) : null);
    if (name) {
      const areas = service?.area_served || [];
      const node = compact({
        '@type': 'Service', '@id': `${pageUrl}#service`, name, description: service?.description, url: pageUrl,
        serviceType: typed ? null : service?.service_type, provider: org ? { '@id': org['@id'] } : null, areaServed: areas.length === 1 ? areas[0] : areas,
      });
      if (free) page.mainEntity = { '@id': node['@id'] };
      nodes.push(node);
    }
  }
  if (recommended.includes('BlogPosting') && !['BlogPosting', 'Article', 'NewsArticle'].some(has)) {
    nodes.push(compact({
      '@type': 'BlogPosting', '@id': `${pageUrl}#article`, headline: decodeText(h1 || title), url: pageUrl, mainEntityOfPage: { '@id': pageId },
      datePublished: pageNode?.datePublished, dateModified: pageNode?.dateModified, publisher: org ? { '@id': org['@id'] } : null,
    }));
  }
  return scriptOf(nodes);
}

/** "<" in a page's own words must not be able to close the script. */
function scriptOf(nodes) {
  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes }, null, 2).replace(/</g, '\\u003c');
  return json.length <= MAX ? `<script type="application/ld+json">\n${json}\n</script>` : null;
}

/**
 * The same change as a preview shows, as code to copy: the page item (short: the SEO plugin already prints the rest under the
 * same @id) and the Service fields Odito adds. `after` = the page's schema after the change, `ops` = the planned changes.
 */
export function previewCodeOf({ after = [], ops = [], pageNodeId = null }) {
  const page = after.find((n) => n['@id'] && n['@id'] === pageNodeId);
  if (!page) return null;
  const service = ops.find((o) => o.op === 'jsonld.service_node');
  return scriptOf([
    compact({ '@type': page['@type'], '@id': page['@id'], url: page.url, name: decodeText(page.name), isPartOf: refOf(page.isPartOf), mainEntity: service ? { '@id': service.node_id } : null }),
    ...(service ? [{ '@type': 'Service', '@id': service.node_id, ...service.fields }] : []),
  ]);
}

const OFF = {
  rank_math: (t) => `In WordPress, edit this page and open Rank Math → Schema. Delete the ${t} schema there.`,
  yoast: (t) => `In WordPress, edit this page and open Yoast SEO → Schema. Change the type so it is no longer ${t} (for Article, set Article type to "None").`,
};
/** What to do with it, in order. `source` = who prints the wrong type; `archive` = a page WordPress builds, without its own editor. */
export function pasteStepsOf({ wrong = [], source = null, archive = false }) {
  const t = wrong.join(' and ');
  return [
    ...(t ? [archive
      ? `In your SEO plugin's settings for this kind of page, turn off the ${t} schema.`
      : (OFF[source] || ((x) => `Turn off the ${x} schema in the plugin or theme that adds it. Otherwise the page keeps both types.`))(t)] : []),
    'Copy the code below.',
    archive
      ? 'WordPress builds this page itself, so it has no editor. Paste the code with a header code plugin (for example WPCode) and show it on this page only.'
      : 'Paste it into this page: a Custom HTML block in the block editor, a Code module in Divi, or an HTML widget in Elementor. Then update the page.',
    'Clear your site\'s cache, then run this check again from On-Page.',
  ];
}
