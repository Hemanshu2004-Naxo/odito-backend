/**
 * suggestionService: the owner's review of an agent suggestion in the chat, BEFORE it reaches the change log.
 *
 *   like / choose   the chosen value goes through the SAME path the agent's propose_* tools use (registry.runTool:
 *                   policy, Bridge, URL on the site, limits, call log, then changeService.propose), so it lands in the
 *                   change log as "Needs your OK". The WordPress connection is checked at click time: without
 *                   WordPress + the Odito SEO Bridge the suggestion becomes accepted_manual (the owner copies it).
 *   dislike         < 3 candidates: one small model call writes a different value (every candidate is kept);
 *                   at 3 candidates: the owner picks one of the three (status choosing).
 *
 * The project always comes from the caller (the ownership-checked request); another project's suggestion is "not
 * found". A short lock (busyUntil) stops a double click from running two model calls or two proposals.
 */
import mongoose from 'mongoose';
import AgentSuggestion, { MAX_CANDIDATES } from '../model/AgentSuggestion.js';
import { SUGGEST_FIELDS, applyRoute } from '../tools/definitions/suggestTools.js';
import { wrapUntrusted, UNTRUSTED_TEXT_INSTRUCTION } from '../../../utils/untrustedText.js';
import { agentStandard } from '../../../config/llmModels.js';
import { requestThinking } from '../costControls.js';

export class SuggestionError extends Error {
  constructor(code, statusCode, message) {
    super(message);
    this.name = 'SuggestionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** The propose_* tool that stores each field as a change for approval. */
export const PROPOSE_TOOL = Object.freeze({
  meta_title: 'propose_meta_title',
  meta_description: 'propose_meta_description',
  image_alt: 'propose_image_alt',
  canonical: 'propose_canonical',
});

const BUSY_MS = 90_000;
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const sameText = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();

/** The only shape a suggestion leaves the API in. */
export function toPublicSuggestion(s) {
  if (!s) return null;
  return {
    id: String(s._id),
    runId: s.runId ? String(s.runId) : null,
    field: s.field,
    fieldLabel: SUGGEST_FIELDS[s.field]?.label || s.field,
    maxChars: SUGGEST_FIELDS[s.field]?.max || null,
    pageUrl: s.pageUrl,
    imageUrl: s.imageUrl ?? null,
    currentValue: s.currentValue ?? null,
    candidates: (s.candidates || []).map((c) => ({ value: c.value, reason: c.reason ?? null, source: c.source, chars: c.value.length, at: c.at })),
    maxCandidates: MAX_CANDIDATES,
    status: s.status,
    chosenIndex: s.chosenIndex ?? null,
    changeId: s.changeId ? String(s.changeId) : null,
    lastError: s.lastError?.code ? { code: s.lastError.code, message: s.lastError.message ?? null } : null,
    createdAt: s.createdAt ?? null,
    updatedAt: s.updatedAt ?? null,
  };
}

// ── default dependencies ─────────────────────────────────────────────────────────────────────────────────────────
/** The newest crawl of the page (same record read_crawled_page reads; never the full HTML). Reads only. */
async function defaultLoadPage({ projectId, pageUrl }) {
  const u = new URL(pageUrl);
  const urls = new Set([u.href]);
  if (u.pathname !== '/' && !u.search) urls.add(u.href.endsWith('/') ? u.href.slice(0, -1) : `${u.href}/`);
  return mongoose.connection.db.collection('seo_page_data').findOne(
    { projectId: new mongoose.Types.ObjectId(String(projectId)), url: { $in: [...urls] } },
    { sort: { _id: -1 }, projection: { url: 1, title: 1, 'meta_tags.description': 1, 'content.headings': 1, 'content.text': 1 } },
  );
}

async function defaultRegistry() {
  return (await import('../tools/registry.js')).getToolRegistry();
}

async function defaultGetWix() {
  return (await import('../../external_integration/wix/wixService.js')).default;
}

async function defaultBuildContext(args) {
  return (await import('../tools/context.js')).buildToolContext(args);
}

const FIELD_RULES = Object.freeze({
  meta_title: 'A meta title of 50-60 characters (never more than 70): the page\'s real topic first, then the brand if it fits.',
  meta_description: 'A meta description of 140-155 characters (never more than 170): what the page offers and why to click, in natural language.',
  image_alt: 'Image alt text under 125 characters: a plain description of what the image most likely shows on this page, never "image of".',
  canonical: 'A canonical URL: one absolute URL on this same site.',
});

/** The regeneration prompt. Fixed rules in the system text; every value read from the site is wrapped as untrusted. */
export function regeneratePrompt({ suggestion, page }) {
  const text = clean(page?.content?.text).slice(0, 2500);
  const headings = Array.isArray(page?.content?.headings) ? page.content.headings.slice(0, 15).map((h) => clean(h?.text ?? h)).filter(Boolean).join(' | ') : '';
  const earlier = (suggestion.candidates || []).map((c, i) => `${i + 1}. ${c.value}`).join('\n');
  const system = [
    'You write ONE alternative SEO value for one field of one web page. The site owner did not like the earlier suggestions, so write a clearly different one (different angle or wording), still accurate.',
    FIELD_RULES[suggestion.field],
    'Use only facts the page shows. Never invent prices, claims, statistics or contact details. Write in the page\'s language. No keyword stuffing.',
    UNTRUSTED_TEXT_INSTRUCTION,
    'Answer with JSON only: {"value": "...", "reason": "one short sentence for the owner: why this one is better"}.',
  ].join('\n');
  const user = [
    `Field: ${SUGGEST_FIELDS[suggestion.field]?.label || suggestion.field}`,
    `Page: ${suggestion.pageUrl}`,
    suggestion.imageUrl ? `Image: ${suggestion.imageUrl}` : null,
    `Current value: ${wrapUntrusted('current_value', suggestion.currentValue || '(empty)', { maxChars: 400 })}`,
    page ? `Page title: ${wrapUntrusted('page_title', page.title || '', { maxChars: 300 })}` : 'Odito has no crawl of this page.',
    page?.meta_tags?.description ? `Page meta description: ${wrapUntrusted('meta_description', page.meta_tags.description, { maxChars: 400 })}` : null,
    headings ? `Headings: ${wrapUntrusted('headings', headings, { maxChars: 800 })}` : null,
    text ? `Start of the page text: ${wrapUntrusted('page_text', text, { maxChars: 2600 })}` : null,
    `Earlier suggestions the owner did NOT like (do not repeat them):\n${earlier}`,
  ].filter(Boolean).join('\n');
  return { system, user };
}

/** One small Sonnet call (services/ai/llm.js: the only Anthropic caller, logged in llm_calls). Returns { value, reason }. */
async function defaultGenerate({ suggestion, page, userId }) {
  const [{ callClaude }] = await Promise.all([import('../../../services/ai/llm.js')]);
  const apiKey = process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY;
  if (!apiKey) throw new SuggestionError('LLM_NOT_CONFIGURED', 503, 'The AI agent is not set up on this server yet.');
  const model = agentStandard();
  const { system, user } = regeneratePrompt({ suggestion, page });
  const thinking = requestThinking({ model, thinking: null });
  const res = await callClaude({ model, max_tokens: 400, system, messages: [{ role: 'user', content: user }], ...(thinking.thinking ? { thinking: thinking.thinking } : {}) },
    { purpose: 'agent:suggestion_regenerate', projectId: String(suggestion.projectId), userId: userId ? String(userId) : null, runId: suggestion.runId ? String(suggestion.runId) : null },
    { headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } });
  if (!res.ok) throw new SuggestionError('REGENERATE_FAILED', 502, 'A new suggestion could not be written just now. Try again.');
  const data = await res.json();
  const out = (data?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('');
  const json = out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1);
  try { return JSON.parse(json); } catch { throw new SuggestionError('REGENERATE_FAILED', 502, 'A new suggestion could not be written just now. Try again.'); }
}

/** Throws unless `value` is a usable value for the field (the same limits suggest_change keeps). */
export function checkValue(field, value) {
  const spec = SUGGEST_FIELDS[field];
  const v = clean(value);
  if (!v || !spec || v.length > spec.max) throw new SuggestionError('REGENERATE_FAILED', 502, 'The new suggestion did not fit the length limit. Try again.');
  if (field === 'canonical' && !/^https?:\/\//i.test(v)) throw new SuggestionError('REGENERATE_FAILED', 502, 'The new suggestion was not a valid URL. Try again.');
  return v;
}

export function createSuggestionService({
  Model = AgentSuggestion,
  generate = defaultGenerate,
  loadPage = defaultLoadPage,
  getRegistry = defaultRegistry,
  buildContext = defaultBuildContext,
  getWix = defaultGetWix,
  now = () => new Date(),
} = {}) {
  async function loadOwned(projectId, id) {
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(projectId)) throw new SuggestionError('NOT_FOUND', 404, 'Suggestion not found.');
    const s = await Model.findOne({ _id: id, projectId });
    if (!s) throw new SuggestionError('NOT_FOUND', 404, 'Suggestion not found.');
    return s;
  }

  /** Takes the short lock; null when another click holds it or the status moved on. */
  async function claim(s, statuses, extra = {}) {
    const t = now();
    return Model.findOneAndUpdate(
      { _id: s._id, projectId: s.projectId, status: { $in: statuses }, $or: [{ busyUntil: null }, { busyUntil: { $lt: t } }], ...extra },
      { $set: { busyUntil: new Date(t.getTime() + BUSY_MS) } },
      { returnDocument: 'after' },
    );
  }
  const release = (s, set = {}, push = null) => Model.findOneAndUpdate(
    { _id: s._id, projectId: s.projectId },
    { $set: { busyUntil: null, ...set }, ...(push ? { $push: { history: push } } : {}) },
    { returnDocument: 'after' },
  );

  /** Created by the suggest_change tool: the agent's first candidate. */
  async function create({ projectId, runId = null, field, pageUrl, imageUrl = null, currentValue = null, value, reason = null }) {
    const t = now();
    return Model.create({
      projectId, runId, field, pageUrl, imageUrl, currentValue,
      candidates: [{ value, reason, source: 'agent', at: t }],
      history: [{ action: 'suggested', index: 0, at: t }],
    });
  }

  async function listForRun({ projectId, runId }) {
    if (!mongoose.isValidObjectId(runId)) return [];
    return Model.find({ projectId, runId }).sort({ createdAt: 1, _id: 1 });
  }

  /** "Don't like it": a new candidate while fewer than 3 exist, else the owner chooses one of the three. */
  async function dislike({ projectId, suggestionId, userId }) {
    const s = await loadOwned(projectId, suggestionId);
    if (s.status !== 'open') throw new SuggestionError('NOT_OPEN', 409, 'This suggestion was already chosen.');
    const n = s.candidates.length;
    if (n >= MAX_CANDIDATES) {
      const done = await Model.findOneAndUpdate(
        { _id: s._id, projectId, status: 'open' },
        { $set: { status: 'choosing', lastError: { code: null, message: null } }, $push: { history: { action: 'disliked', index: n - 1, at: now(), by: userId } } },
        { returnDocument: 'after' },
      );
      if (!done) throw new SuggestionError('NOT_OPEN', 409, 'This suggestion was already chosen.');
      return done;
    }
    const claimed = await claim(s, ['open'], { candidates: { $size: n } });
    if (!claimed) throw new SuggestionError('BUSY', 409, 'A new suggestion is already being written.');
    let value; let reason;
    try {
      const page = await loadPage({ projectId, pageUrl: s.pageUrl }).catch(() => null);
      const out = await generate({ suggestion: claimed, page, userId });
      value = checkValue(s.field, out?.value);
      if (claimed.candidates.some((c) => sameText(c.value, value))) throw new SuggestionError('REGENERATE_FAILED', 502, 'The new suggestion repeated an earlier one. Try again.');
      reason = clean(out?.reason).slice(0, 200) || null;
    } catch (error) {
      const e = error instanceof SuggestionError ? error : new SuggestionError('REGENERATE_FAILED', 502, 'A new suggestion could not be written just now. Try again.');
      await release(claimed, { lastError: { code: e.code, message: e.message } });
      throw e;
    }
    const t = now();
    const done = await Model.findOneAndUpdate(
      { _id: s._id, projectId, status: 'open', candidates: { $size: n } },
      {
        $set: { busyUntil: null, lastError: { code: null, message: null } },
        $push: { candidates: { value, reason, source: 'regenerate', at: t }, history: { $each: [{ action: 'disliked', index: n - 1, at: t, by: userId }, { action: 'regenerated', index: n, at: t, by: userId }] } },
      },
      { returnDocument: 'after' },
    );
    if (!done) throw new SuggestionError('NOT_OPEN', 409, 'This suggestion changed while the new one was being written.');
    return done;
  }

  /**
   * "Like it" (index = the latest candidate, while open) or the pick from the three (while choosing). Plugin connected:
   * the value goes through propose_<field> (same checks as the agent's own proposals) to the change log as "Needs your
   * OK". Not connected: accepted_manual (the owner copies it). A refusal leaves the suggestion as it was, with the reason.
   */
  async function choose({ projectId, suggestionId, index, project, user }) {
    const s = await loadOwned(projectId, suggestionId);
    if (!['open', 'choosing'].includes(s.status)) throw new SuggestionError('ALREADY_CHOSEN', 409, 'This suggestion was already added.');
    const i = Number.isInteger(index) ? index : s.candidates.length - 1;
    if (i < 0 || i >= s.candidates.length) throw new SuggestionError('INVALID_CHOICE', 400, 'Choose one of the suggestions shown.');
    if (s.status === 'open' && i !== s.candidates.length - 1) throw new SuggestionError('INVALID_CHOICE', 400, 'Only the suggestion shown can be liked.');
    const claimed = await claim(s, [s.status]);
    if (!claimed) throw new SuggestionError('BUSY', 409, 'This suggestion is already being added.');
    const candidate = claimed.candidates[i];
    const t = now();
    const by = user?._id ?? null;

    let ctx;
    try {
      ctx = await buildContext({ project, user, runId: claimed.runId ? String(claimed.runId) : null });
    } catch {
      await release(claimed);
      throw new SuggestionError('SITE_UNAVAILABLE', 502, 'The site connection could not be checked. Try again.');
    }
    const route = applyRoute(ctx, claimed.field, claimed.pageUrl);
    const reasonText = (candidate.reason && candidate.reason.length >= 10 ? candidate.reason : "Chosen by the site owner from the agent's suggestions.").slice(0, 500);
    if (route === 'wix') return chooseOnWix({ claimed, candidate, i, t, by, reasonText });
    if (route !== 'wordpress' || !PROPOSE_TOOL[claimed.field]) {
      return release(claimed, { status: 'accepted_manual', chosenIndex: i, lastError: { code: null, message: null } }, { action: 'accepted_manual', index: i, at: t, by });
    }

    const registry = await getRegistry();
    const input = {
      pageUrl: claimed.pageUrl,
      value: candidate.value,
      reason: (candidate.reason && candidate.reason.length >= 10 ? candidate.reason : 'Chosen by the site owner from the agent\'s suggestions.').slice(0, 500),
      ...(claimed.field === 'image_alt' ? { imageUrl: claimed.imageUrl } : {}),
    };
    const result = await registry.runTool(ctx, PROPOSE_TOOL[claimed.field], input);
    let parsed = null;
    try { parsed = JSON.parse(result.content); } catch { /* handled below */ }
    if (result.isError || !parsed?.changeId) {
      const code = result.code || parsed?.error?.code || 'PROPOSE_FAILED';
      const message = String(parsed?.error?.message || 'It could not be added to the change log. Nothing was changed.').slice(0, 300);
      await release(claimed, { lastError: { code, message } });
      throw new SuggestionError(code, code === 'NO_CHANGE' ? 409 : 422, message);
    }
    return release(claimed, {
      status: 'accepted', chosenIndex: i, changeId: new mongoose.Types.ObjectId(String(parsed.changeId)), lastError: { code: null, message: null },
    }, { action: 'accepted', index: i, at: t, by });
  }

  /**
   * Any page on a connected Wix site (static page, blog post, store product): only the liked field is sent, so the
   * other one stays exactly as Wix has it. The change goes through the Wix approval flow (draft/live check for static
   * pages, publish, verify, undo). A page Wix does not know (WIX_PAGE_NOT_MATCHED) becomes copy-and-paste, with the
   * reason kept; any other refusal (draft/live conflict, no change, Wix error) leaves the suggestion open with it.
   */
  async function chooseOnWix({ claimed, candidate, i, t, by, reasonText }) {
    const projectId = String(claimed.projectId);
    let change;
    try {
      const wix = await getWix();
      const field = claimed.field === 'meta_title' ? { title: candidate.value } : { description: candidate.value };
      ({ change } = await wix.proposePageSeo({ projectId, pageUrl: claimed.pageUrl, ...field, reason: reasonText }));
    } catch (error) {
      if (error?.code === 'WIX_PAGE_NOT_MATCHED') {
        return release(claimed, { status: 'accepted_manual', chosenIndex: i, lastError: { code: error.code, message: String(error.message).slice(0, 600) } }, { action: 'accepted_manual', index: i, at: t, by });
      }
      const code = error?.code || 'PROPOSE_FAILED';
      const message = String(error?.message || 'It could not be added to the change log. Nothing was changed.').slice(0, 600);
      const status = Number(error?.statusCode || error?.status) || (code === 'NO_CHANGE' ? 409 : 422);
      await release(claimed, { lastError: { code, message } });
      throw new SuggestionError(code, status >= 400 && status < 600 ? status : 422, message);
    }
    return release(claimed, {
      status: 'accepted', chosenIndex: i, changeId: new mongoose.Types.ObjectId(String(change._id ?? change.id)), lastError: { code: null, message: null },
    }, { action: 'accepted', index: i, at: t, by });
  }

  return { create, listForRun, dislike, choose };
}

let defaultService = null;
export function getSuggestionService() {
  if (!defaultService) defaultService = createSuggestionService();
  return defaultService;
}
export function __setSuggestionServiceForTests(service) { defaultService = service; }

export default { createSuggestionService, getSuggestionService, toPublicSuggestion, SuggestionError };
