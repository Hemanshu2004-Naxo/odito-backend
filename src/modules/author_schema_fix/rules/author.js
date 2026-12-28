/**
 * Rules C, D, E, keyed per WordPress author (Person fixes are site-wide per author; the ledger is too).
 *
 * C author_name_bio: real visible name + bio in an author box, and the Article author is a Person
 *   with that name. Odito never publishes a placeholder ("admin") or the site name as a Person.
 * D person_schema_linked: the Person carries role/expertise (jobTitle, knowsAbout, description,
 *   sameAs, worksFor) from Odito author meta; missing facts are requested, never invented. A write is
 *   planned only when the auditor's rule will pass on the result (worksFor, sameAs or url, jobTitle or
 *   description); otherwise the missing fact is requested, since reverify would roll the write back.
 * E author_photo: a real photo (local avatar or an existing Gravatar) in the author box, alt = name,
 *   and the same image on the Person.
 * The audit accepts C and E only when the VISIBLE author box is right (rules 2026-12-10.1), so the
 * opt-in author box is the recommended fix whenever the page has none.
 */
import { asArray, nodeById, typesOf, isArticleNode } from '../../schema-evidence/shared/schemaGraph.js';
import {
  isArticlePage, classifyAuthorName, siteNamesOf, bioOk, personIdFor, personNodeFor, visibleAuthorBox,
  hasRealPhoto, normName, seoPluginOf, graphOf, SCHEMA_PLUGINS_V1, seoPluginLabelOf } from './factsHelpers.js';
import { manual, WRITE_OPS } from './operations.js';

const NAME_PROBLEMS = {
  placeholder: (n) => `The author name "${n}" is a placeholder, not a real name.`,
  site_name: (n) => `The author is the site or brand ("${n}"), not a person.`,
  email: () => 'The author name is an email address.',
  organization: (n) => `"${n}" looks like an organization, not a person.`,
};

/** 'person' | a problem kind; asks the judgment only for one-word names no code list decides. */
export async function authorNameVerdict(facts, author, judgments) {
  const kind = classifyAuthorName(author, siteNamesOf(facts));
  if (kind !== 'unsure') return kind;
  const judged = judgments?.authorName ? await judgments.authorName({ name: author.display_name, siteNames: siteNamesOf(facts) }) : null;
  return judged && judged !== 'unsure' ? judged : 'person';
}

/** Same image, ignoring Gravatar size/default/rating query parameters. */
export function sameImage(a, b) {
  if (!a || !b) return false;
  const g = (u) => /\/avatar\/([a-f0-9]{32,64})/i.exec(u)?.[1]?.toLowerCase();
  if (g(a) && g(b)) return g(a) === g(b);
  return String(a).split('?')[0] === String(b).split('?')[0];
}

const archiveUsable = (author) => author?.archive?.ok === true && author?.archive?.indexable === true;

/**
 * What a NEW Person node must carry besides the fix's own fields: the author's real name, plus the archive URL when it
 * is indexable. Null when the name is a placeholder / site / brand name: Odito creates no Person then.
 */
export async function newPersonBasics(facts, author, judgments) {
  if ((await authorNameVerdict(facts, author, judgments)) !== 'person') return null;
  const fields = { name: author.display_name };
  const sources = { name: 'wordpress.authors.display_name' };
  if (archiveUsable(author)) { fields.url = author.archive_url; sources.url = 'wordpress.authors.archive_url'; }
  return { fields, sources };
}

/**
 * The opt-in Odito author box for this author: offered (recommended, with a preview) while it is off; when it is
 * already on and the page still shows no box, a manual step instead (the theme does not print it, or a cache holds
 * the old page), never the same offer again.
 */
function authorBoxOp(author, requires) {
  if (author.odito_author_box === true) {
    return manual('author_box_not_shown', 'Odito\'s author box is turned on for this author, but the page does not show it. Purge your site\'s page cache and check again. If it still does not show, your theme does not print the post content in the usual way: add an author box with your theme or page builder instead.');
  }
  return { op: 'author_box.enable_offer', author_user_id: author.user_id, recommended: true, requires, preview: boxPreview(author) };
}

const nameFirstRequest = (author) => ({
  op: 'author_meta.request', author_user_id: author.user_id, fields: ['display_name'],
  reason: `This page has no Person schema for ${author.display_name ? `"${author.display_name}"` : 'the author'}, and Odito creates one only with a real name.`,
});

/**
 * Rule B writes the Article author as a reference to the author's Person @id. When no node with that @id is on the
 * page (no SEO plugin, or a plugin that prints no Person for this author), the same issue creates that Person, so the
 * Article never points at a missing node and the fix does not depend on another issue being applied. The Person op
 * runs first (units.js writes Person units before the post's schema). A placeholder name creates nothing: the
 * owner saves a real name first (needs_input, no write).
 */
export async function withArticleAuthorPerson(facts, result, judgments) {
  const article = result.ops.find((o) => o.op === 'schema_evidence.update' && o.entity === 'article' && o.fields?.author?.['@id']);
  const author = (facts.authors || [])[0];
  if (!article || !author) return result;
  const pid = article.fields.author['@id'];
  if (nodeById(graphOf(facts), pid)) return result;
  const basics = await newPersonBasics(facts, author, judgments);
  if (!basics) {
    const request = nameFirstRequest(author);
    return {
      ...result, status: 'needs_input', reasons: [...result.reasons, request.reason],
      ops: [...result.ops.filter((o) => !WRITE_OPS.has(o.op)), request],
    };
  }
  const person = { op: 'schema_evidence.update', entity: 'person', node_id: pid, author_user_id: author.user_id, create: true, fields: basics.fields, sources: basics.sources };
  return { ...result, ops: [person, ...result.ops], reasons: [...result.reasons, `The Article's author gets a Person node (${Object.keys(basics.fields).join(', ')}).`] };
}

function boxPreview(author) {
  return {
    name: author.display_name,
    job_title: author.job_title || '',
    bio: author.bio || '',
    image: hasRealPhoto(author) ? { url: author.avatar.url, alt: author.display_name, width: author.avatar.width, height: author.avatar.height } : null,
    link: archiveUsable(author) ? author.archive_url : null,
  };
}

function schemaBlocked(facts) {
  return SCHEMA_PLUGINS_V1.has(seoPluginOf(facts)) ? null
    : manual('seo_plugin_not_supported', `Update the author's Person schema in ${seoPluginLabelOf(facts)}; Odito supports Rank Math, Yoast or no SEO plugin in this version.`);
}

function statusOf(ops) {
  if (!ops.length) return 'pass';
  if (ops.some((o) => o.op === 'manual.instruction' && o.blocking !== false)) return 'manual_required';
  if (ops.some((o) => o.op === 'author_meta.request')) return 'needs_input';
  if (ops.some((o) => o.op === 'author_box.enable_offer')) return 'offer';
  return 'auto_fix';
}

const finish = (out, issue) => {
  out.status = statusOf(out.ops);
  if (out.status === 'pass' && issue) out.status = 'false_positive';
  return out;
};

// ── C ─────────────────────────────────────────────────────────────────────────────────────

export async function planAuthor(facts, { issue, judgments }) {
  const out = { rule_id: 'author_name_bio', reasons: [], ops: [], notes: [] };
  if (!isArticlePage(facts)) return { ...out, status: 'not_applicable', reasons: ['Author checks apply to article pages only.'] };
  const authors = facts.authors || [];
  if (!authors.length) {
    out.ops.push(manual('no_wordpress_author', 'This post has no WordPress author. Set one in the post editor.'));
    return finish(out, issue);
  }
  for (const author of authors) {
    const uid = author.user_id;
    const verdict = await authorNameVerdict(facts, author, judgments);
    const nameOk = verdict === 'person';
    const request = [];
    if (!nameOk) { out.reasons.push(NAME_PROBLEMS[verdict](author.display_name)); request.push('display_name'); }
    if (!bioOk(author.bio)) { out.reasons.push(author.display_name ? `The author "${author.display_name}" has no biography of at least 6 words.` : 'The author has no biography of at least 6 words.'); request.push('bio'); }
    if (request.length) out.ops.push({ op: 'author_meta.request', author_user_id: uid, fields: request, reason: out.reasons.join(' ') });

    const box = visibleAuthorBox(facts, author);
    if (!box || !bioOk(box.bio)) {
      out.reasons.push(box ? 'The author box shows no biography.' : 'No author box with the author\'s name and bio on the page.');
      out.ops.push(authorBoxOp(author, request));
    }

    const person = personNodeFor(facts, author);
    const fields = {}; const sources = {};
    if (nameOk && (!person || normName(person.name) !== normName(author.display_name))) {
      fields.name = author.display_name; sources.name = 'wordpress.authors.display_name';
      out.reasons.push(person ? `The schema author is "${person.name}", not "${author.display_name}".` : 'The Article author is not a Person in the schema.');
    }
    if (nameOk && archiveUsable(author) && person?.url !== author.archive_url) { fields.url = author.archive_url; sources.url = 'wordpress.authors.archive_url'; }
    if (!nameOk && person && normName(person.name) === normName(author.display_name)) {
      out.notes.push(`The Person schema publishes "${person.name}"; it is replaced once a real name is saved.`);
    }
    if (author.archive && !archiveUsable(author)) out.notes.push('The author archive is noindexed or does not load, so it is not used as the Person URL.');
    if (Object.keys(fields).length) {
      const blocked = schemaBlocked(facts);
      if (blocked) out.ops.push(blocked);
      else out.ops.push({ op: 'schema_evidence.update', entity: 'person', node_id: personIdFor(author), author_user_id: uid, create: !person, fields, sources });
    }
  }
  return finish(out, issue);
}

// ── D ─────────────────────────────────────────────────────────────────────────────────────

const PERSON_FIELD_WORDS = { name: 'the name', jobTitle: 'the job title', knowsAbout: 'topics', description: 'the bio', sameAs: 'profile links', worksFor: 'the employer (your organization)', url: 'the author page', image: 'the photo' };
const plainFields = (keys) => {
  const w = keys.map((k) => PERSON_FIELD_WORDS[k] || k);
  return w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w.at(-1)}` : w[0] || 'its details';
};
const GAP_LABELS = { job_title: 'job title', knows_about: 'areas of expertise', same_as: 'profile links (sameAs)', works_for_site: 'link to the site\'s organization (worksFor)' };
const filled = (v) => (Array.isArray(v) ? v.length > 0 : (v && typeof v === 'object' ? Object.keys(v).length > 0 : Boolean(String(v ?? '').trim())));

/**
 * The site's organization on the page, for the author's worksFor: a node typed only Organization first, then the
 * Article's publisher when it is an Organization, then any node typed Organization (Rank Math's ["Person","Organization"]).
 */
function publisherOf(facts) {
  const graph = facts.rendered?.graph || [];
  const orgs = graph.filter((n) => n?.['@id'] && typesOf(n).includes('Organization'));
  const pubId = graph.find(isArticleNode)?.publisher?.['@id'];
  return orgs.find((n) => typesOf(n).length === 1) || orgs.find((n) => n['@id'] === pubId) || orgs[0] || null;
}

export async function planExpertise(facts, { issue, judgments }) {
  const out = { rule_id: 'person_schema_linked', reasons: [], ops: [], notes: [] };
  if (!isArticlePage(facts)) return { ...out, status: 'not_applicable', reasons: ['Author checks apply to article pages only.'] };
  for (const author of facts.authors || []) {
    const uid = author.user_id;
    const person = personNodeFor(facts, author);
    const fields = {}; const sources = {}; const request = [];
    const have = (k) => (Array.isArray(person?.[k]) ? person[k].length > 0 : Boolean(String(person?.[k] || '').trim()));
    if (!have('jobTitle')) {
      if (author.job_title) { fields.jobTitle = author.job_title; sources.jobTitle = 'odito_meta.job_title'; } else request.push('job_title');
    }
    if (!have('knowsAbout')) {
      if (author.knows_about?.length) { fields.knowsAbout = author.knows_about.slice(0, 10); sources.knowsAbout = 'odito_meta.knows_about'; } else request.push('knows_about');
    }
    if (!have('description') && bioOk(author.bio)) { fields.description = author.bio.trim().slice(0, 500); sources.description = 'wordpress.authors.bio'; }
    const sameAs = asArray(person?.sameAs);
    const missingSameAs = (author.same_as || []).filter((u) => !sameAs.includes(u));
    if (missingSameAs.length) { fields.sameAs = [...new Set([...sameAs, ...author.same_as])]; sources.sameAs = 'odito_meta.same_as'; } else if (!author.same_as?.length) request.push('same_as');
    const pub = publisherOf(facts);
    let noOrganization = false;
    if (!person?.worksFor) {
      if (!author.works_for_site) request.push('works_for_site');
      else if (pub) { fields.worksFor = { '@id': pub['@id'] }; sources.worksFor = 'odito_meta.works_for_site+rendered.graph.organization'; }
      else noOrganization = true;
    }
    // What the auditor checks on the Person after the write: an identity link (sameAs or url) is required, so missing
    // sameAs is a real gap when the Person would have no url either (a new Person gets the archive url when indexable).
    const basicsPreview = person ? null : await newPersonBasics(facts, author, judgments);
    const after = { ...(person || {}), ...(basicsPreview?.fields || {}), ...fields };
    const identityMissing = !filled(after.sameAs) && !filled(after.url);
    const realGaps = request.filter((f) => f !== 'same_as' || identityMissing);
    if (noOrganization && !realGaps.length) {
      out.ops.push(manual('no_organization_schema', 'The page has no Organization in its structured data for the author\'s worksFor to point at. Set up the site\'s Organization schema in your SEO plugin (or Odito\'s Organization fix) first.'));
      out.reasons.push('The Person needs worksFor, and the page has no Organization node to link it to.');
      continue;
    }
    if (realGaps.length) {
      const suggestions = judgments?.knowsAbout && realGaps.includes('knows_about')
        ? await judgments.knowsAbout({ title: facts.post?.title, headings: (facts.content?.headings || []).map((h) => h.text).slice(0, 20) })
        : null;
      out.ops.push({ op: 'author_meta.request', author_user_id: uid, fields: request, ...(suggestions?.length ? { suggestions: { knows_about: suggestions } } : {}), reason: `Odito needs ${request.map((f) => GAP_LABELS[f] || f.replace(/_/g, ' ')).join(', ')} for ${author.display_name}; it never invents them.` });
      out.reasons.push(`The Person schema has no ${realGaps.map((f) => GAP_LABELS[f] || f.replace(/_/g, ' ')).join(' or ')} and Odito has none on file.`);
    }
    if (Object.keys(fields).length) {
      const blocked = schemaBlocked(facts);
      const basics = blocked || person ? null : basicsPreview;
      if (blocked) out.ops.push(blocked);
      else if (!person && !basics) {
        const request = nameFirstRequest(author);
        out.ops.push(request);
        out.reasons.push(request.reason);
      } else {
        out.ops.push({ op: 'schema_evidence.update', entity: 'person', node_id: personIdFor(author), author_user_id: uid, create: !person, fields: { ...basics?.fields, ...fields }, sources: { ...basics?.sources, ...sources } });
        out.reasons.push(`The author's Person schema gets ${plainFields(Object.keys(fields))} from the author profile.`);
      }
    }
  }
  return finish(out, issue);
}

// ── E ─────────────────────────────────────────────────────────────────────────────────────

export async function planPhoto(facts, { issue, judgments }) {
  const out = { rule_id: 'author_photo', reasons: [], ops: [], notes: [] };
  if (!isArticlePage(facts)) return { ...out, status: 'not_applicable', reasons: ['Author checks apply to article pages only.'] };
  for (const author of facts.authors || []) {
    const uid = author.user_id;
    const nameOk = (await authorNameVerdict(facts, author, judgments)) === 'person';
    if (!hasRealPhoto(author)) {
      const why = author.avatar?.source === 'gravatar' && author.avatar?.gravatar_exists === false
        ? 'WordPress shows a default avatar: there is no Gravatar for this author.'
        : author.avatar?.gravatar_exists == null && author.avatar?.source === 'gravatar' ? 'Could not confirm a Gravatar photo exists.' : 'The author has no photo.';
      out.reasons.push(why);
      out.ops.push({ op: 'author_meta.request', author_user_id: uid, fields: nameOk ? ['avatar'] : ['avatar', 'display_name'], reason: why });
      continue;
    }
    const box = visibleAuthorBox(facts, author);
    const boxPhotoOk = box?.image && box.image.src && !box.image.is_default_avatar && normName(box.image.alt) === normName(author.display_name);
    if (!boxPhotoOk) {
      out.reasons.push(box ? 'The author box has no real photo with the author\'s name as alt text.' : 'No author box with a photo on the page.');
      out.ops.push(authorBoxOp(author, nameOk ? [] : ['display_name']));
    }
    const person = personNodeFor(facts, author);
    const personImage = typeof person?.image === 'string' ? person.image : person?.image?.url || null;
    if (nameOk && !sameImage(personImage, author.avatar.url)) {
      const blocked = schemaBlocked(facts);
      // nameOk here, so a new Person always gets its name (newPersonBasics is not null)
      const basics = blocked || person ? null : await newPersonBasics(facts, author, judgments);
      if (blocked) out.ops.push(blocked);
      else out.ops.push({ op: 'schema_evidence.update', entity: 'person', node_id: personIdFor(author), author_user_id: uid, create: !person, fields: { ...basics?.fields, image: author.avatar.url }, sources: { ...basics?.sources, image: `wordpress.authors.avatar.${author.avatar.source}` } });
    }
    if (!nameOk) {
      out.reasons.push('The photo alt text must be a real name; save the author\'s name first.');
      out.ops.push({ op: 'author_meta.request', author_user_id: uid, fields: ['display_name'], reason: 'The author box photo uses the author name as alt text.' });
    }
  }
  return finish(out, issue);
}
