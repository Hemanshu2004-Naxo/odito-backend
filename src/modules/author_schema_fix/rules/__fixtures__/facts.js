/**
 * Facts documents for the rule-engine tests. The base is the real naxonify.com/technical-seo capture
 * (test-fixtures/author-schema-fix: Bridge page-facts shape + the python extractor's rendered
 * signals); the other site setups are small, explicit variations of it, built in code so each test
 * shows exactly what differs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeFacts } from '../../collector/pageFactsCollector.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SHARED = path.resolve(here, '../../../../../../test-fixtures/author-schema-fix');
const load = (f) => JSON.parse(fs.readFileSync(path.join(SHARED, f), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

export const naxonifyWordpress = () => load('naxonify-technical-seo.page-facts.json');
export const naxonifyRendered = () => load('naxonify-technical-seo.rendered.json');

export function naxonifyFacts({ gravatarExists = true } = {}) {
  const wordpress = naxonifyWordpress();
  return mergeFacts({ wordpress, rendered: naxonifyRendered(), gravatar: { [wordpress.authors[0].avatar.gravatar_hash]: gravatarExists } });
}

/** A real, complete author on the naxonify base: name, bio, role, local photo, visible author box, Person in schema. */
export function goodAuthorFacts() {
  const f = naxonifyFacts();
  const a = f.authors[0];
  Object.assign(a, {
    display_name: 'Jane Smith', user_login: 'jsmith', nicename: 'jane-smith', archive_url: 'https://naxonify.com/author/jane-smith/',
    bio: 'Jane leads technical SEO audits at Naxonify and has fixed crawl issues for over 200 sites.',
    job_title: 'SEO Lead', knows_about: ['Technical SEO', 'Site audits'], same_as: ['https://www.linkedin.com/in/janesmith'],
    avatar: { source: 'local', attachment_id: 9, url: 'https://naxonify.com/wp-content/uploads/jane.jpg', width: 400, height: 400, gravatar_hash: null, gravatar_exists: null },
    archive: { ok: true, indexable: true, robots: null, error: null },
    existing_person_id: 'https://naxonify.com/author/jane-smith/',
    works_for_site: true,
  });
  const g = f.rendered.graph;
  const person = g.find((n) => n['@id'] === 'https://naxonify.com/author/admin/');
  Object.assign(person, {
    '@id': 'https://naxonify.com/author/jane-smith/', name: 'Jane Smith', url: 'https://naxonify.com/author/jane-smith/',
    image: 'https://naxonify.com/wp-content/uploads/jane.jpg', jobTitle: 'SEO Lead', knowsAbout: ['Technical SEO', 'Site audits'],
    description: a.bio, sameAs: ['https://www.linkedin.com/in/janesmith'], worksFor: { '@id': 'https://naxonify.com/#organization' },
  });
  g.find((n) => n['@type'] === 'BlogPosting').author = { '@id': 'https://naxonify.com/author/jane-smith/', name: 'Jane Smith' };
  f.rendered.signals.author_boxes = [{ name: 'Jane Smith', bio: a.bio, hidden: false, image: { src: a.avatar.url, alt: 'Jane Smith', width: 96, height: 96, is_default_avatar: false, gravatar: null } }];
  return f;
}

/** Shallow helper: same facts with an environment change. */
export function withEnv(facts, env) {
  const f = clone(facts);
  f.environment = { ...f.environment, ...env };
  f.scope = { supported: ['rank_math', 'yoast', 'none'].includes(f.environment.seo_plugin) && ['gutenberg', 'classic', 'divi'].includes(f.environment.builder), reasons: [] };
  return f;
}

/** A small page: given content headings (levels/texts), rendered with a theme title H1 outside the content. */
export function outlineFacts({ builder = 'gutenberg', headings, templateH1 = true, contentH1Title = false, extraRendered = [], classic = null }) {
  const f = withEnv(naxonifyFacts(), { builder, adapters: [`${builder}_heading`] });
  f.page.post_id = 77;
  f.post.title = 'Page Title';
  f.content = {
    builder, synced_patterns: 0, truncated: false,
    headings: builder === 'divi' ? [] : headings.map(([level, text, extra = {}], index) => (builder === 'classic'
      ? { index, level, text, source: 'html', offset: 100 * (index + 1), tag_html: `<h${level}>${text}</h${level}>`, occurrences: 1, ...(classic?.[index] || {}), ...extra }
      : { index, level, tag_level: level, text, source: 'block', block_path: [index * 2], anchor: null, class_name: null, ...extra })),
  };
  const rendered = [];
  if (templateH1) rendered.push({ level: 1, text: 'Page Title', region: 'header', hidden: false });
  if (contentH1Title) rendered.push({ level: 1, text: 'Page Title', region: 'content', hidden: false });
  for (const [level, text] of headings) rendered.push({ level, text, region: 'content', hidden: false });
  for (const h of extraRendered) rendered.push({ hidden: false, region: 'content', ...h });
  f.rendered.signals.heading_outline = rendered.map((h, index) => ({ index, ...h }));
  return f;
}

export { clone };
