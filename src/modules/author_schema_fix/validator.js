/**
 * Author & Schema Auto-Fix validator (Step 3). Runs on the rule engine's plan BEFORE anything is
 * applied. An issue passes only when ALL of these hold; otherwise it becomes manual_required and
 * loses every write op (the owner gets one manual instruction saying why):
 *
 *   1. shape     every op is one of the 9 typed operations, well formed (operations.js)
 *   2. trace     every value written comes from the facts: WordPress post/author data, Odito author
 *                meta, or a node already in the rendered graph (`sources` names where; the validator
 *                re-derives the value from there and compares)
 *   3. target    every op points at something that exists now: the @id is in the graph, the heading
 *                at that block path / offset has that text and that level
 *   4. graph     simulated rebuild of the graph with the issue's ops applied: no new broken @id
 *                reference, at most one Article, at most one Person per author, the Article author
 *                is a Person, no placeholder / site-name Person
 *   5. outline   simulated outline with the heading ops applied: each heading changed once, content
 *                skips gone when the issue is the hierarchy, a single H1 when it is multiple H1
 *
 * Issues are validated in engine order and the ops of the ones apply writes NOW (auto_fix /
 * approval_required) accumulate, so a later issue is checked against the page as those earlier valid
 * issues leave it. An offer or needs_input issue is validated too, but its ops are not carried forward:
 * apply does not write it, so no later issue may rely on it (e.g. on the Person name the author-box
 * offer would add). Pure: no I/O.
 */
import { typesOf, asArray, isArticleNode, nodeById } from '../schema-evidence/shared/schemaGraph.js';
import { opProblems, manual, WRITE_OPS, EXECUTABLE_STATUSES } from './rules/operations.js';
import { applyServiceOp, serviceTraceProblem } from './rules/serviceNode.js';
import { classifyAuthorName, siteNamesOf, localToIso, referencedIds, signalsOf, bioOk } from './rules/factsHelpers.js';
import { contentOutline, skipsOf } from './rules/headings.js';

export const VALIDATOR_VERSION = 1;
const HEADING_OPS = new Set(['heading.retag', 'builder.heading_level']);
const clone = (v) => JSON.parse(JSON.stringify(v));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ids = (v) => asArray(v).map((x) => (x && typeof x === 'object' ? x['@id'] : null)).filter(Boolean);

function authorById(facts, uid) {
  return (facts.authors || []).find((a) => a.user_id === uid) || null;
}
const personIdsOf = (a) => [a?.existing_person_id, a?.person_id?.value].filter(Boolean);

// ── 2. trace ─────────────────────────────────────────────────────────────────────────────────

/** Re-derives one written value from the source the op names. Returns a problem string or null. */
export function traceProblem(facts, op, field, value, graphNow) {
  const source = op.sources?.[field];
  const post = facts.post || {};
  const tz = { timezoneString: post.timezone_string, gmtOffset: post.gmt_offset };
  const author = op.entity === 'person' ? authorById(facts, op.author_user_id) : (facts.authors || [])[0];
  const eq = (expected) => (sameJson(expected, value) ? null : `${field}: value does not match ${source}`);
  switch (source) {
    case 'wordpress.post.title': return post.title && value === String(post.title).slice(0, 110) ? null : `${field}: not the post title`;
    case 'wordpress.post.date+timezone': return eq(localToIso(post.date, tz));
    case 'wordpress.post.modified+timezone': return eq(localToIso(post.modified, tz));
    case 'wordpress.post.featured_image': return eq(post.featured_image?.url || null);
    case 'wordpress.authors[0].person_id': return value && personIdsOf(author).includes(value['@id']) && Object.keys(value).length === 1 ? null : `${field}: not the author's Person @id`;
    case 'rendered.graph.publisher':
    case 'rendered.graph.webpage': {
      const node = value && nodeById(graphNow, value['@id']);
      if (!node || Object.keys(value).length !== 1) return `${field}: @id is not a node on the page`;
      if (source === 'rendered.graph.webpage' && !typesOf(node).some((t) => /Page$/.test(t))) return `${field}: @id is not the page node`;
      return null;
    }
    case 'wordpress.authors.display_name': return eq(author?.display_name);
    case 'wordpress.authors.archive_url':
      if (!(author?.archive?.ok === true && author?.archive?.indexable === true)) return `${field}: the author archive is not indexable`;
      return eq(author.archive_url);
    case 'wordpress.authors.bio': return bioOk(author?.bio) && value === String(author.bio).trim().slice(0, 500) ? null : `${field}: not the author's bio`;
    case 'odito_meta.job_title': return eq(author?.job_title || null);
    case 'odito_meta.knows_about': return Array.isArray(value) && value.length && value.every((v) => (author?.knows_about || []).includes(v)) ? null : `${field}: not from the author profile`;
    case 'odito_meta.same_as': {
      const person = nodeById(graphNow, op.node_id);
      const allowed = new Set([...asArray(person?.sameAs), ...(author?.same_as || [])]);
      return Array.isArray(value) && value.length && value.every((v) => allowed.has(v)) ? null : `${field}: link not in the author profile`;
    }
    case 'odito_meta.works_for_site+rendered.graph.organization':
      if (!author?.works_for_site) return `${field}: the author is not marked as working for the site`;
      return value && nodeById(graphNow, value['@id']) && typesOf(nodeById(graphNow, value['@id'])).includes('Organization') ? null : `${field}: organization @id not on the page`;
    case 'wordpress.authors.avatar.local':
    case 'wordpress.authors.avatar.gravatar': {
      const a = author?.avatar || {};
      const real = (a.source === 'local' && a.url) || (a.source === 'gravatar' && a.gravatar_exists === true);
      if (!real || `wordpress.authors.avatar.${a.source}` !== source) return `${field}: no confirmed real photo`;
      return eq(a.url);
    }
    default: return `${field}: unknown source "${source}"`;
  }
}

// ── 4. graph simulation ──────────────────────────────────────────────────────────────────────

function brokenRefs(graph) {
  const have = new Set(graph.map((n) => n['@id']).filter(Boolean));
  return [...referencedIds(graph).keys()].filter((id) => !have.has(id));
}

/** Applies schema ops to a graph copy. Returns { graph, problems }. */
export function applySchemaOps(graph, ops) {
  const g = clone(graph);
  const problems = [];
  for (const op of ops) {
    if (op.op === 'jsonld.set_type') {
      const node = nodeById(g, op.node_id);
      if (!node) { problems.push(`set_type: ${op.node_id} is not on the page`); continue; }
      if (!sameJson(typesOf(node), op.from)) { problems.push(`set_type: ${op.node_id} is ${typesOf(node).join(',')}, not ${op.from.join(',')}`); continue; }
      node['@type'] = op.to;
    } else if (op.op === 'jsonld.remove_node') {
      const i = g.findIndex((n) => n['@id'] === op.node_id);
      if (i < 0) { problems.push(`remove_node: ${op.node_id} is not on the page`); continue; }
      if (referencedIds(g).get(op.node_id)) { problems.push(`remove_node: ${op.node_id} is referenced by another node`); continue; }
      g.splice(i, 1);
    } else if (op.op === 'jsonld.service_node') {
      const problem = applyServiceOp(g, op);
      if (problem) problems.push(problem);
    } else if (op.op === 'schema_evidence.update') {
      let node = op.match === 'article_type' ? g.find(isArticleNode) : nodeById(g, op.node_id);
      if (!node && op.create) {
        node = { '@type': op.entity === 'person' ? 'Person' : 'Article', '@id': op.node_id };
        g.push(node);
      }
      if (!node) { problems.push(`update: ${op.node_id} is not on the page and the op does not create it`); continue; }
      if (op.create && op.entity === 'person' && !typesOf(node).includes('Person')) { problems.push(`update: ${op.node_id} exists and is not a Person`); continue; }
      Object.assign(node, clone(op.fields));
    }
  }
  return { graph: g, problems };
}

export function graphInvariantProblems(facts, before, after) {
  const p = [];
  const newBroken = brokenRefs(after).filter((id) => !brokenRefs(before).includes(id));
  if (newBroken.length) p.push(`broken @id reference(s): ${newBroken.join(', ')}`);
  const articles = after.filter(isArticleNode);
  if (articles.length > 1) p.push(`${articles.length} Article nodes`);
  const siteNames = siteNamesOf(facts);
  for (const a of facts.authors || []) {
    const pids = personIdsOf(a);
    const persons = after.filter((n) => typesOf(n).includes('Person') && pids.includes(n['@id']));
    if (persons.length > 1) p.push(`${persons.length} Person nodes for author ${a.user_id}`);
  }
  const touchedPersons = after.filter((n) => typesOf(n).includes('Person') && (facts.authors || []).some((a) => personIdsOf(a).includes(n['@id'])));
  for (const n of touchedPersons) {
    const beforeNode = nodeById(before, n['@id']);
    if (beforeNode && beforeNode.name === n.name) continue; // name unchanged by this issue
    if (!String(n.name || '').trim()) { p.push(`Person ${n['@id']} would have no name`); continue; }
    const kind = classifyAuthorName({ display_name: n.name }, siteNames);
    if (['placeholder', 'site_name', 'email', 'organization'].includes(kind)) p.push(`Person "${n.name}" is not a real name`);
  }
  for (const art of articles) {
    for (const id of ids(art.author)) {
      const target = nodeById(after, id);
      if (target && !typesOf(target).includes('Person')) p.push(`Article author ${id} is not a Person`);
    }
  }
  return p;
}

// ── 3 + 5. heading targets and outline ───────────────────────────────────────────────────────

function headingTarget(outline, op) {
  if (op.op === 'builder.heading_level') {
    return outline.items.find((h) => h.kind === 'divi' && h.rendered_index === op.rendered_index) || null;
  }
  if (op.adapter === 'gutenberg_heading' && op.locator?.tag_html) {
    // A heading inside a Custom HTML block: that block, that exact markup.
    return outline.items.find((h) => h.kind === 'gutenberg' && h.source === 'html_in_block' && h.block_name === 'core/html' && sameJson(h.block_path, op.locator.block_path) && h.tag_html === op.locator.tag_html) || null;
  }
  if (op.adapter === 'gutenberg_heading') return outline.items.find((h) => h.kind === 'gutenberg' && sameJson(h.block_path, op.locator?.block_path) && h.source === 'block') || null;
  if (op.adapter === 'classic_heading') return outline.items.find((h) => h.kind === 'classic' && h.offset === op.locator?.offset && h.tag_html === op.locator?.tag_html) || null;
  return null;
}

export function headingProblems(facts, outline, levels, ops, ruleId) {
  const p = [];
  const seen = new Set();
  for (const op of ops.filter((o) => HEADING_OPS.has(o.op))) {
    if (op.post_id !== facts.page?.post_id) { p.push(`"${op.text}": op is for post ${op.post_id}, not ${facts.page?.post_id}`); continue; }
    const h = headingTarget(outline, op);
    if (!h) { p.push(`"${op.text}": no heading at that location`); continue; }
    if (String(h.text).trim() !== String(op.text).trim()) { p.push(`"${op.text}": the heading there reads "${h.text}"`); continue; }
    if (levels.get(h.index) !== op.from) { p.push(`"${op.text}": it is H${levels.get(h.index)}, not H${op.from}`); continue; }
    if (seen.has(h.index)) { p.push(`"${op.text}": changed twice`); continue; }
    if ((h.kind === 'classic' || h.source === 'html_in_block') && h.occurrences !== 1) { p.push(`"${op.text}": its markup is not unique`); continue; }
    seen.add(h.index);
    levels.set(h.index, op.to);
  }
  if (p.length) return p;
  const contentLevels = outline.items.map((h) => levels.get(h.index));
  const base = outline.pageH1Outside ? 1 : 0;
  if (ruleId === 'heading_hierarchy_skipped') {
    const left = skipsOf(contentLevels, base);
    if (left.length) p.push(`content headings still skip levels: ${left.join(', ')}`);
  }
  if (ruleId === 'multiple_h1_tags') {
    const h1 = outline.themeH1Count + contentLevels.filter((l) => l === 1).length;
    if (h1 > 1) p.push(`${h1} H1 headings remain`);
  }
  return p;
}

// ── plan ─────────────────────────────────────────────────────────────────────────────────────

function failIssue(issue, problems) {
  return {
    ...issue,
    status: 'manual_required',
    ops: [...issue.ops.filter((o) => !WRITE_OPS.has(o.op)), manual('validation_failed', `Odito did not apply this fix because a safety check failed: ${problems.slice(0, 3).join('; ')}. Fix it manually or re-check the page.`)],
    validation: { passed: false, problems },
  };
}

/**
 * @param {object} facts collector output
 * @param {{ issues: object[] }} plan rule engine output
 * @returns {{ validator_version: number, issues: object[], graph: object[] }} graph = the simulated graph after every valid issue
 */
export function validatePlan(facts, plan) {
  const original = Array.isArray(facts?.rendered?.graph) ? facts.rendered.graph : [];
  let graph = clone(original);
  const outline = contentOutline(facts);
  let levels = new Map(outline.items.map((h) => [h.index, h.level]));
  const out = [];

  for (const issue of plan?.issues || []) {
    const writes = (issue.ops || []).filter((o) => WRITE_OPS.has(o.op));
    if (!writes.length) { out.push({ ...issue, validation: { passed: true, problems: [], writes: 0 } }); continue; }

    // 1. shape
    const problems = issue.ops.flatMap((o) => opProblems(o).map((x) => `${o?.op}: ${x}`));
    // 2 + 3 (schema). trace values and check targets against the graph as earlier issues left it
    const schemaOps = writes.filter((o) => !HEADING_OPS.has(o.op));
    for (const op of schemaOps) {
      if (op.op === 'schema_evidence.update') {
        for (const [k, v] of Object.entries(op.fields || {})) {
          const t = traceProblem(facts, op, k, v, graph);
          if (t) problems.push(t);
        }
        if (op.entity === 'person') {
          const author = authorById(facts, op.author_user_id);
          if (!author) problems.push(`person: author ${op.author_user_id} is not an author of this post`);
          else if (!personIdsOf(author).includes(op.node_id)) problems.push(`person: ${op.node_id} is not this author's Person @id`);
        }
      }
      if (op.op === 'jsonld.service_node') {
        const t = serviceTraceProblem(facts, op, graph);
        if (t) problems.push(t);
      }
      if (op.op === 'jsonld.set_type' || op.op === 'jsonld.remove_node') {
        const pageLevel = new Set(signalsOf(facts).schema?.page_level_types || []);
        const node = nodeById(graph, op.node_id);
        if (node && !typesOf(node).some((t) => pageLevel.has(t))) problems.push(`${op.op}: ${op.node_id} is not a page-level node`);
      }
    }
    // 4. graph simulation
    let nextGraph = graph;
    if (!problems.length && schemaOps.length) {
      const sim = applySchemaOps(graph, schemaOps);
      problems.push(...sim.problems);
      if (!sim.problems.length) {
        problems.push(...graphInvariantProblems(facts, graph, sim.graph));
        nextGraph = sim.graph;
      }
    }
    // 3 + 5 (headings)
    let nextLevels = levels;
    if (!problems.length && writes.some((o) => HEADING_OPS.has(o.op))) {
      nextLevels = new Map(levels);
      problems.push(...headingProblems(facts, outline, nextLevels, writes, issue.rule_id));
    }

    if (problems.length) { out.push(failIssue(issue, problems)); continue; }
    if (EXECUTABLE_STATUSES.has(issue.status)) {
      graph = nextGraph;
      levels = nextLevels;
    }
    out.push({ ...issue, validation: { passed: true, problems: [], writes: writes.length } });
  }
  return { validator_version: VALIDATOR_VERSION, issues: out, graph };
}
