/**
 * Author & Schema Auto-Fix rule engine (Step 2). Pure planning: facts in, typed ops out, no I/O
 * except the optional judgments (judgments.js, off by default).
 *
 * Python detects, Node fixes: a rule runs for an issue the audit reported on this page (seo_page_issues
 * rows for the page, with their context). With `all: true` every rule runs (preview / tests), and a
 * rule with nothing to do returns 'pass'.
 *
 * Statuses, most blocking first:
 *   manual_required  Odito will not change it (theme output, unsupported plugin/builder, unsafe target)
 *   needs_input      the owner must supply a fact first (real name, bio, role, photo)
 *   approval_required valid write ops, but too big to apply without a preview + approve (more than
 *                    HEADING_AUTO_APPLY_MAX headings change on the page; approval UI is Step 6)
 *   offer            the fix is the opt-in author box (recommended, previewed)
 *   auto_fix         typed write ops, ready for validation (Step 3)
 *   false_positive   the audit reported it, but the live page already satisfies the rule
 *   pass / not_applicable
 */
import { planPageType } from './pageType.js';
import { planArticleFacts } from './articleFacts.js';
import { planAuthor, planExpertise, planPhoto, withArticleAuthorPerson } from './author.js';
import { planMultipleH1, planHeadingHierarchy } from './headings.js';
import { opProblems, manual, WRITE_OPS } from './operations.js';
import { HEADING_BUILDERS_V1, SCHEMA_PLUGINS_V1, seoPluginLabelOf, builderLabelOf } from './factsHelpers.js';

export const ENGINE_VERSION = 1;

/** Heading edits apply automatically only when at most this many headings change on the page (F + G together). */
export const HEADING_AUTO_APPLY_MAX = 5;
const HEADING_OPS = new Set(['heading.retag', 'builder.heading_level']);
const HEADING_RULES = new Set(['multiple_h1_tags', 'heading_hierarchy_skipped']);

export const RULE_ORDER = Object.freeze([
  'invalid_schema_type', 'article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo',
  'multiple_h1_tags', 'heading_hierarchy_skipped',
]);

const ENTITY_LABELS = { article: 'Article', person: 'author (Person)', organization: 'Organization' };
const FIELD_LABELS = { jobTitle: 'job title', knowsAbout: 'topics', sameAs: 'profile links', worksFor: 'employer', dateModified: 'date modified', datePublished: 'date published', mainEntityOfPage: 'page link' };
const listOf = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a.at(-1)}` : a[0] || '');

/**
 * Outside the v1 setup (an SEO plugin other than Rank Math / Yoast / none, or a builder other than Gutenberg / Classic /
 * Divi): nothing is written, requested or offered on that page. Every planned change becomes a plain manual step that
 * says exactly what to change and where, so the owner can do it in their own tools (approved scope, 2026-12-10).
 */
export function scopeLimit(facts) {
  const scope = facts?.scope;
  if (!scope || scope.supported !== false) return null;
  const plugin = facts?.environment?.seo_plugin || 'unknown';
  const builder = facts?.environment?.builder || 'unknown';
  const pluginOut = !SCHEMA_PLUGINS_V1.has(plugin);
  const builderOut = !HEADING_BUILDERS_V1.has(builder);
  if (!pluginOut && !builderOut) return null;
  const uses = [pluginOut && seoPluginLabelOf(facts), builderOut && builderLabelOf(facts)].filter(Boolean);
  return {
    why: `This page uses ${listOf(uses)}. In this version Odito changes pages only on sites with Rank Math, Yoast or no SEO plugin, built with the block editor, the Classic editor or Divi, so it shows the steps instead.`,
    editor: builderOut ? builderLabelOf(facts) : 'the WordPress editor',
    seo: pluginOut ? seoPluginLabelOf(facts) : 'your SEO plugin',
  };
}

function manualStepFor(op, limit) {
  switch (op.op) {
    case 'heading.retag':
    case 'builder.heading_level':
      return `Change the heading "${op.text}" from H${op.from} to H${op.to} in ${limit.editor}.`;
    case 'schema_evidence.update': {
      const fields = Object.keys(op.fields || {}).map((f) => FIELD_LABELS[f] || f);
      return `In ${limit.seo}, ${op.create ? 'add' : 'update'} the ${ENTITY_LABELS[op.entity] || op.entity} schema${fields.length ? `: ${listOf(fields)}` : ''}.`;
    }
    case 'jsonld.set_type':
      return `In ${limit.seo}, change the page's schema type from ${[].concat(op.from || []).join(' / ') || 'its current type'} to ${op.to}.`;
    case 'jsonld.remove_node':
      return `In ${limit.seo}, remove the extra ${[].concat(op.type || op.types || 'schema').join(' / ')} block from this page.`;
    case 'jsonld.service_node':
      return `In ${limit.seo}, add a Service schema with the name and description of the service on this page.`;
    case 'author_meta.request':
      return `In WordPress, open Users → Profile for the author and fill in: ${listOf((op.fields || []).map((f) => ({ display_name: 'a real name', bio: 'a short bio', avatar: 'a photo', job_title: 'a job title', knows_about: 'topics', same_as: 'profile links', works_for_site: 'whether they work for your business' }[f] || f)))}.`;
    case 'author_box.enable_offer':
      return `Show the author's name, photo and bio on the post with your theme's or ${limit.editor === 'the WordPress editor' ? 'page builder\'s' : `${limit.editor}'s`} author box.`;
    default:
      return null;
  }
}

// Manual steps whose cause is the theme, not the setup: they stand as they are.
const THEME_ONLY_CODES = new Set(['theme_header_h1', 'theme_template_headings']);

function limitToScope(result, limit) {
  const open = ['auto_fix', 'approval_required', 'needs_input', 'offer'].includes(result.status);
  if (!open && result.status !== 'manual_required') return result;
  const ops = result.ops || [];
  if (!open && ops.length && ops.every((op) => op.op === 'manual.instruction' && THEME_ONLY_CODES.has(op.code))) return result;
  // A rule's own manual result can still carry an offer or a request next to its steps: outside v1 those become plain
  // steps too, so nothing is written, requested or offered on this page.
  const steps = [];
  const seen = new Set();
  for (const op of ops) {
    const step = op.op === 'manual.instruction' ? (op.text ? op : null) : (() => { const t = manualStepFor(op, limit); return t ? manual('setup_not_supported', t) : null; })();
    if (step && !seen.has(step.text)) { seen.add(step.text); steps.push(step); }
  }
  if (!steps.length) steps.push(manual('setup_not_supported', `Make this change in ${limit.seo === 'your SEO plugin' ? limit.editor : limit.seo}.`));
  const { approval, ...rest } = result;
  return {
    ...rest,
    status: 'manual_required',
    reasons: (result.reasons || []).includes(limit.why) ? result.reasons : [limit.why, ...(result.reasons || [])],
    ops: steps,
    notes: (result.notes || []).filter((n) => !/approve|automatically/i.test(n)),
  };
}

export const DEFAULT_SEVERITY = Object.freeze({
  invalid_schema_type: 'medium', article_schema: 'high', author_name_bio: 'medium', person_schema_linked: 'medium',
  author_photo: 'medium', multiple_h1_tags: 'high', heading_hierarchy_skipped: 'medium', heading_hierarchy_template: 'low',
});

const TEMPLATE_PATH = 'headings.hierarchy.template';
export const isTemplateHeadingIssue = (i) => i?.rule_id === 'heading_hierarchy_skipped' && i?.data_path === TEMPLATE_PATH;

function templateHeadingResult(issue) {
  return {
    rule_id: 'heading_hierarchy_skipped', key: 'heading_hierarchy_template', reasons: [String(issue.issue_message || 'Skipped heading levels in the site template.')],
    ops: [manual('theme_template_headings', 'These headings are printed by the theme (header, menu, sidebar or footer), the same on every page. Odito does not change theme files; change the widget or menu titles in the theme settings.')],
    notes: [], status: 'manual_required', _audit: issue,
  };
}

/** Keeps only well-formed ops; a malformed op is a planning bug, so the issue falls back to manual. */
function sanitize(result) {
  const bad = [];
  const ops = result.ops.filter((op) => {
    const p = opProblems(op);
    if (p.length) bad.push(`${op?.op}: ${p.join('; ')}`);
    return !p.length;
  });
  if (!bad.length) return result;
  return {
    ...result, status: 'manual_required', ops: [...ops.filter((o) => !WRITE_OPS.has(o.op)), manual('planning_error', 'Odito could not plan this fix safely. Fix it manually or contact support.')],
    notes: [...result.notes, `internal: ${bad.join(' | ')}`],
  };
}

/**
 * @param {object} facts collector output (mergeFacts)
 * @param {{ auditIssues?: object[], all?: boolean, judgments?: object }} [opts]
 * @returns {Promise<{ engine_version: number, page_url: string|null, scope: object, issues: object[] }>}
 */
export async function runEngine(facts, { auditIssues = [], all = false, judgments = null } = {}) {
  const byRule = new Map();
  const templateIssues = [];
  for (const i of auditIssues) {
    if (isTemplateHeadingIssue(i)) templateIssues.push(i);
    else if (RULE_ORDER.includes(i?.rule_id) && !byRule.has(i.rule_id)) byRule.set(i.rule_id, i);
  }
  const ctxFor = (rule) => ({ issue: byRule.get(rule) || null, judgments });
  const wanted = (rule) => all || byRule.has(rule);

  const results = [];
  const run = async (rule, fn) => { if (wanted(rule)) results.push(await fn(facts, ctxFor(rule))); };

  await run('invalid_schema_type', planPageType);
  // B plus the author's Person when the Article would point at a node that is not on the page (see withArticleAuthorPerson)
  await run('article_schema', async (f, ctx) => withArticleAuthorPerson(f, planArticleFacts(f, ctx), ctx.judgments));
  await run('author_name_bio', planAuthor);
  await run('person_schema_linked', planExpertise);
  await run('author_photo', planPhoto);

  // F before G; G keeps F's heading changes fixed (F always computed when G runs).
  let h1 = null;
  if (wanted('multiple_h1_tags') || wanted('heading_hierarchy_skipped')) h1 = planMultipleH1(facts, ctxFor('multiple_h1_tags'));
  if (wanted('multiple_h1_tags')) results.push(h1);
  if (wanted('heading_hierarchy_skipped')) {
    const fixed = wanted('multiple_h1_tags') && h1.status === 'auto_fix' ? h1.changes : new Map();
    results.push(planHeadingHierarchy(facts, { ...ctxFor('heading_hierarchy_skipped'), fixed }));
  }
  for (const t of templateIssues) results.push(templateHeadingResult(t));

  // Outside the v1 setup: steps only, nothing written (before the size gate: there is nothing to approve).
  const limit = scopeLimit(facts);
  if (limit) for (let i = 0; i < results.length; i += 1) results[i] = limitToScope(results[i], limit);

  // Size gate: a large outline change is shown for approval instead of applied automatically.
  const headingResults = results.filter((r) => HEADING_RULES.has(r.rule_id) && r.status === 'auto_fix');
  const changed = headingResults.reduce((n, r) => n + r.ops.filter((o) => HEADING_OPS.has(o.op)).length, 0);
  if (changed > HEADING_AUTO_APPLY_MAX) {
    for (const r of headingResults) {
      r.status = 'approval_required';
      r.approval = { reason: 'large_heading_change', headings_changed: changed, auto_apply_max: HEADING_AUTO_APPLY_MAX };
      r.notes.push(`${changed} headings change on this page; Odito applies heading changes automatically only up to ${HEADING_AUTO_APPLY_MAX}. Review the before/after outline and approve.`);
    }
  }

  // A heading typed inside a Custom HTML block: the page's own CSS may style it by its tag (".hero h1"), so the new
  // tag can look different. Always shown for approval, never applied automatically.
  for (const r of results) {
    if (!HEADING_RULES.has(r.rule_id) || r.status !== 'auto_fix' || !r.ops.some((o) => o.html_block)) continue;
    r.status = 'approval_required';
    r.approval = { ...(r.approval || {}), reason: r.approval?.reason || 'html_block_heading' };
    const names = r.ops.filter((o) => o.html_block).map((o) => `"${o.text}"`).join(', ');
    r.notes.push(`${names} ${r.ops.filter((o) => o.html_block).length > 1 ? 'are' : 'is'} typed inside a Custom HTML block. If the page's CSS styles the old tag (for example ".hero h1"), the heading can look different after the change: check the page after applying, and add the new tag to that CSS rule or undo in one click.`);
  }

  const issues = results.map((r) => {
    const { changes, _audit, ...rest } = r;
    const issue = _audit || byRule.get(r.rule_id);
    const key = rest.key || r.rule_id;
    return sanitize({
      key,
      ...rest,
      // rows stored before 2026-12-23 still say high for this rule
      severity: (key === 'heading_hierarchy_template' ? 'low' : key === 'invalid_schema_type' ? 'medium' : issue?.severity) || DEFAULT_SEVERITY[key] || 'medium',
      audit_issue: issue ? { rule_id: issue.rule_id, dedup_key: issue.dedup_key || null, data_path: issue.data_path || null } : null,
    });
  });

  // The Haiku dry-run record (judgments.dryRunLog) is internal: it goes to the server log only and is never part of
  // the plan, so it can never reach an API response, the stored plan or the dashboard.
  return { engine_version: ENGINE_VERSION, page_url: facts?.page?.url || null, scope: facts?.scope || null, issues };
}
