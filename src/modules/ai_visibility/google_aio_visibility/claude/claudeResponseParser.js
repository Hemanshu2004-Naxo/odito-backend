import { normalizeUrl } from '../../shared/services/citationNormalizationService.js';
import { GoogleAioProviderError, GOOGLE_AIO_ERROR } from '../provider/providerErrors.js';
import { parseProviderDatetime } from '../provider/responseParser.js';

/**
 * Response validation and normalization for Claude LLM Responses (Live). Pure.
 *
 * Shape handled (the response of the manual check, docs.dataforseo.com/v3/ai_optimization/claude/llm_responses/live):
 *   tasks[0].result[0] { model_name, input_tokens, output_tokens, web_search_calls, money_spent, datetime, fan_out_queries[], items[] }
 *   items[] element { type: "message", sections[] } and sections[] element { type: "text", text, annotations: null | [{ title, url ... }] }.
 * The answer is the text sections joined IN ORDER with nothing between them (the provider splits one answer around each citation);
 * the sources are the annotation URLs. Anything not recognised is skipped, never guessed.
 *
 * Unlike Google, Claude always answers: an empty answer is a malformed response, not "no AI Overview".
 */

const MAX_TEXT = 20_000;
const MAX_REFERENCES = 100;
const str = (v, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/** One annotation -> a safe reference record, or null (no usable URL) / { rejected: true } (not a safe http(s) URL). */
function toReference(raw) {
  const r = obj(raw);
  if (!r) return null;
  const url = str(r.url ?? r.link, 2000);
  if (!url) return null;
  const n = normalizeUrl(url);
  if (!n.ok) return { rejected: true };
  return {
    url: url.slice(0, 2000), normalizedUrl: n.url, host: n.host, title: str(r.title, 300), source: null, domain: str(r.domain, 200),
    snippet: str(r.text ?? r.cited_text ?? r.description, 500), kind: 'reference',
  };
}

const MAX_SEARCH_RESULTS = 50;
const MAX_RAW_RESULTS = 100;
const MAX_RAW_KEYS = 20;

/**
 * The pages Claude FOUND while searching (`result.search_results`), as opposed to the ones it CITED (annotations). Pure and defensive:
 * a missing, empty or non-list value is "nothing found", an entry that is not an object or has no safe http(s) URL is dropped (and counted),
 * and the same page found twice is kept once (the first one, with a missing title or snippet filled from the duplicate).
 * These never feed the mention or citation analysis: they are stored and shown apart from the cited sources.
 *
 * `raw` is the provider's list as received, kept for future analysis: only plain values (strings capped, numbers, booleans, null), at most
 * MAX_RAW_KEYS keys per entry and MAX_RAW_RESULTS entries, so a bad payload cannot bloat a document.
 * @returns {{ items: object[], rejected: number, raw: object[]|null }}
 */
export function extractSearchResults(value) {
  if (!Array.isArray(value)) return { items: [], rejected: 0, raw: null };
  const items = [];
  const byUrl = new Map();
  let rejected = 0;
  const raw = [];
  for (const entry of value) {
    const e = obj(entry);
    if (!e) { rejected += 1; continue; }
    if (raw.length < MAX_RAW_RESULTS) {
      const plain = {};
      for (const [k, v] of Object.entries(e).slice(0, MAX_RAW_KEYS)) {
        if (typeof v === 'string') plain[k] = v.slice(0, 2000);
        else if (v === null || typeof v === 'number' || typeof v === 'boolean') plain[k] = v;
      }
      raw.push(plain);
    }
    const url = str(e.url ?? e.link, 2000);
    const n = url ? normalizeUrl(url) : { ok: false };
    if (!n.ok) { rejected += 1; continue; }
    const title = str(e.title, 300);
    const snippet = str(e.snippet ?? e.text ?? e.description, 500);
    const existing = byUrl.get(n.url);
    if (existing) {
      if (!existing.title && title) existing.title = title;
      if (!existing.snippet && snippet) existing.snippet = snippet;
      if (!existing.publishedAt) existing.publishedAt = parseProviderDatetime(e.date);
      continue;
    }
    if (items.length >= MAX_SEARCH_RESULTS) continue;
    const item = { url: url.slice(0, 2000), normalizedUrl: n.url, host: n.host, domain: str(e.domain, 200), title, snippet, publishedAt: parseProviderDatetime(e.date) };
    byUrl.set(n.url, item);
    items.push(item);
  }
  return { items, rejected, raw };
}

/**
 * @returns {{requestId:string|null, cost:number|null, datetime:Date|null, modelName:string|null, usage:{inputTokens:number|null,outputTokens:number|null,webSearchCalls:number|null},
 *   fanOutQueries:string[], text:string, markdown:string, references:object[], rejectedReferences:number,
 *   searchResults:object[], searchResultsRejected:number, rawSearchResults:object[]|null}}
 * @throws {GoogleAioProviderError} MALFORMED_RESPONSE when there is no task or result, `items` is not a list, or there is no answer text
 */
export function parseClaudeResponse(data) {
  const task = obj(data?.tasks?.[0]);
  const result = Array.isArray(task?.result) ? obj(task.result[0]) : null;
  if (!task || !result) throw new GoogleAioProviderError(GOOGLE_AIO_ERROR.MALFORMED_RESPONSE);
  if (result.items != null && !Array.isArray(result.items)) throw new GoogleAioProviderError(GOOGLE_AIO_ERROR.MALFORMED_RESPONSE);

  const parts = [];
  const seen = new Set();
  const references = [];
  let rejectedReferences = 0;
  for (const item of arr(result.items)) {
    const message = obj(item);
    if (!message || message.type !== 'message') continue;
    for (const s of arr(message.sections)) {
      const section = obj(s);
      if (!section) continue;
      if (section.type === 'text' && typeof section.text === 'string') parts.push(section.text);
      for (const a of arr(section.annotations)) {
        const ref = toReference(a);
        if (!ref) continue;
        if (ref.rejected) { rejectedReferences += 1; continue; }
        if (seen.has(ref.normalizedUrl) || references.length >= MAX_REFERENCES) continue;
        seen.add(ref.normalizedUrl);
        references.push(ref);
      }
    }
  }

  const text = parts.join('').trim().slice(0, MAX_TEXT);
  if (!text) throw new GoogleAioProviderError(GOOGLE_AIO_ERROR.MALFORMED_RESPONSE);

  // Found, not cited: kept apart from `references` and never read by the analysis. A bad value here never fails the answer.
  const found = extractSearchResults(result.search_results);

  return {
    requestId: typeof task.id === 'string' ? task.id : null,
    // The task cost (the result's money_spent is the same figure): a missing cost stays null, never 0.
    cost: finite(task.cost) ?? finite(result.money_spent),
    datetime: parseProviderDatetime(result.datetime),
    modelName: str(result.model_name, 100),
    usage: { inputTokens: finite(result.input_tokens), outputTokens: finite(result.output_tokens), webSearchCalls: finite(result.web_search_calls) },
    fanOutQueries: arr(result.fan_out_queries).map((q) => str(q, 300)).filter(Boolean).slice(0, 20),
    // Claude writes markdown: the same text serves as both (the client renders it escaped).
    text,
    markdown: text,
    references,
    rejectedReferences,
    searchResults: found.items,
    searchResultsRejected: found.rejected,
    rawSearchResults: found.raw,
  };
}

export default { parseClaudeResponse, extractSearchResults };
