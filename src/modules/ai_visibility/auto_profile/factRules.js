import { isIndustryValue } from '../../../config/industries.js';
import { sanitizeFact, normalizeKey } from '../shared/utils/text.js';

/**
 * What Claude read becomes a fact only when CODE can confirm it: the quote is on one of the pages we fetched, places and numbers in the
 * value are in the quote, and the confidence is not low. Anything else is dropped; an empty field is always better than a wrong one.
 */
export const SINGLE = Object.freeze(['industry', 'scope', 'business_name', 'kind_of_business', 'office_city', 'office_region', 'office_country', 'main_target_city', 'target_country', 'language']);
export const LISTS = Object.freeze({ services: 10, other_target_cities: 6, areas_served: 6, customer_types: 6, customer_problems: 6, customer_requirements: 6, buying_requirements: 6 });
export const FIELDS = Object.freeze([...SINGLE, ...Object.keys(LISTS)]);
export const SCOPES = Object.freeze(['local', 'national', 'international', 'local_and_national']);

export const fold = (s) => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const pageText = (p) => fold([p.title, p.description, ...(p.schema || []), p.footer, p.text].join(' '));

/** Words that promise something. A value may use one only when its quote does: "free consultation" is not "consultation". */
const CLAIMS = /\b(free|gratis|gratuit[ao]?s?|kostenlos\w*|guarantee\w*|garant\w*|24 7|same day|next day|certified|licensed|award\w*|best|cheap\w*|affordable|lowest|unlimited|insured|nationwide|worldwide)\b/g;
const PLACES = new Set(['office_city', 'main_target_city', 'other_target_cities']);

const COUNTRY = /^[A-Z]{2}$/;
const regionOf = (code) => { try { return new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(code) || null; } catch { return null; } };
const LANG = /^[a-z]{2}$/;
let countryNames = null;
/** "United Kingdom" for a page that writes "UK": a country name in English is a fair reading of its abbreviation. */
function isCountryName(v) {
  if (!countryNames) { countryNames = new Set(); for (let a = 65; a <= 90; a += 1) for (let b = 65; b <= 90; b += 1) { const n = regionOf(String.fromCharCode(a, b)); if (n) countryNames.add(fold(n)); } }
  return countryNames.has(fold(v));
}

function normalizeValue(field, raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  if (field === 'industry') return isIndustryValue(v) ? v : null;
  if (field === 'scope') return SCOPES.includes(v) ? v : null;
  if (field === 'office_country' || field === 'target_country') { const c = v.toUpperCase() === 'UK' ? 'GB' : v.toUpperCase(); return COUNTRY.test(c) && regionOf(c) ? c : null; }
  if (field === 'language') { const l = v.toLowerCase().slice(0, 2); return LANG.test(l) ? l : null; }
  return sanitizeFact(v, 100, { allowUrlLike: field === 'business_name' }).value;
}

/** Why a fact is refused, or null. `sources` = [{ url, text(folded) }]. */
function refusal(field, value, fact, sources) {
  if (!value) return 'INVALID_VALUE';
  if (fact.confidence === 'low' || !['high', 'medium'].includes(fact.confidence)) return 'LOW_CONFIDENCE';
  const quote = fold(fact.evidence);
  if (quote.length < 3) return 'NO_QUOTE';
  if (!sources.some((s) => s.text.includes(quote))) return 'QUOTE_NOT_ON_SITE';
  const v = fold(value);
  if (PLACES.has(field) && !quote.includes(v)) return 'PLACE_NOT_IN_QUOTE';
  if (LISTS[field] || field === 'kind_of_business') {
    const missing = [...(v.match(CLAIMS) || []), ...(v.match(/\d+/g) || [])].filter((w) => !` ${quote} `.includes(` ${w} `));
    if (missing.length) return 'CLAIM_NOT_IN_QUOTE';
  }
  // A quote may only introduce a list of areas ("we serve all of the following areas:"), so the place itself must be on the site too.
  if (field === 'areas_served' && !isCountryName(value) && !v.split(' ').filter((w) => w.length > 3).every((w) => sources.some((s) => s.text.includes(w)))) return 'PLACE_NOT_ON_SITE';
  // An inferred place decides which market is measured, so it needs high confidence.
  if (fact.basis !== 'found' && (field === 'main_target_city' || field === 'office_city')) return 'PLACE_ONLY_INFERRED';
  return null;
}

/**
 * @param {object[]} raw facts as Claude returned them
 * @param {object[]} pages the pages that were read
 * @returns {{ facts: object[], dropped: {field, value, reason}[] }}
 */
export function checkFacts(raw, pages, { now = new Date() } = {}) {
  const sources = pages.map((p) => ({ url: p.url, text: pageText(p) }));
  const facts = [];
  const dropped = [];
  const seen = new Set();
  for (const f of Array.isArray(raw) ? raw : []) {
    if (!f || !FIELDS.includes(f.field)) continue;
    const value = normalizeValue(f.field, f.value);
    const reason = refusal(f.field, value, f, sources);
    if (reason) { dropped.push({ field: f.field, value: String(f.value ?? '').slice(0, 100), reason }); continue; }
    const key = LISTS[f.field] ? `${f.field}:${normalizeKey(value)}` : f.field;
    if (seen.has(key) || (LISTS[f.field] && facts.filter((x) => x.field === f.field).length >= LISTS[f.field])) continue;
    seen.add(key);
    const quote = fold(f.evidence);
    const claimed = sources.find((s) => s.url.replace(/\/+$/, '') === String(f.url || '').replace(/\/+$/, '') && s.text.includes(quote));
    facts.push({
      field: f.field, value, sourceUrl: (claimed || sources.find((s) => s.text.includes(quote))).url,
      evidence: String(f.evidence).replace(/\s+/g, ' ').trim().slice(0, 300), confidence: f.confidence, origin: f.basis === 'found' ? 'found' : 'inferred', checkedAt: now,
    });
  }
  return { facts, dropped };
}

// Country endings used as ordinary addresses by businesses everywhere: they say nothing about the market.
const GENERIC_CC = new Set(['io', 'co', 'ai', 'me', 'tv', 'cc', 'ly', 'gg', 'fm', 'to', 'sh', 'ws', 'app', 'gl', 'st', 'eu', 'su', 'is', 'la', 'vc', 'im', 'so', 'nu', 'ac']);
const CC_ALIAS = { uk: 'GB' };
const DIAL = { 1: null, 7: null, 27: 'ZA', 20: 'EG', 30: 'GR', 31: 'NL', 32: 'BE', 33: 'FR', 34: 'ES', 36: 'HU', 39: 'IT', 40: 'RO', 41: 'CH', 43: 'AT', 44: 'GB', 45: 'DK', 46: 'SE', 47: 'NO', 48: 'PL', 49: 'DE', 51: 'PE', 52: 'MX', 54: 'AR', 55: 'BR', 56: 'CL', 57: 'CO', 60: 'MY', 61: 'AU', 62: 'ID', 63: 'PH', 64: 'NZ', 65: 'SG', 66: 'TH', 81: 'JP', 82: 'KR', 84: 'VN', 86: 'CN', 90: 'TR', 91: 'IN', 92: 'PK', 94: 'LK', 212: 'MA', 233: 'GH', 234: 'NG', 254: 'KE', 351: 'PT', 353: 'IE', 358: 'FI', 380: 'UA', 420: 'CZ', 852: 'HK', 880: 'BD', 886: 'TW', 965: 'KW', 966: 'SA', 968: 'OM', 971: 'AE', 972: 'IL', 973: 'BH', 974: 'QA', 977: 'NP' };

/** Countries the site's address, phone numbers and hreflang point to. Each entry says where it comes from. */
export function countrySignals(pages) {
  const out = [];
  const add = (country, kind, evidence, url) => { if (country && !out.some((x) => x.kind === kind && x.country === country)) out.push({ country, kind, evidence, url }); };
  const home = pages[0];
  if (!home) return out;
  const tld = new URL(home.url).hostname.split('.').pop().toLowerCase();
  if (tld.length === 2 && !GENERIC_CC.has(tld) && regionOf((CC_ALIAS[tld] || tld).toUpperCase())) add(CC_ALIAS[tld] || tld.toUpperCase(), 'domain', `.${tld}`, home.url);
  for (const p of pages) {
    for (const phone of p.phones || []) {
      if (!phone.startsWith('+') && !phone.startsWith('00')) continue;
      const digits = phone.replace(/^(\+|00)/, '');
      const c = DIAL[digits.slice(0, 3)] || DIAL[digits.slice(0, 2)];
      if (c) add(c, 'phone', phone, p.url);
    }
  }
  const langs = home.hreflang.map((h) => h.split('-')[1]?.toUpperCase()).filter((c) => COUNTRY.test(c || ''));
  if (new Set(langs).size === 1) add(langs[0], 'hreflang', home.hreflang.join(', ').slice(0, 100), home.url);
  return out;
}

/**
 * The country customers are searched in. Claude's reading first; then the office country of a business that is not international; then the
 * address signals, only when all of them agree. Disagreement or silence = null: the customer is asked, because it changes every result.
 */
export function decideCountry(facts, pages, { now = new Date() } = {}) {
  const get = (f) => facts.find((x) => x.field === f);
  const target = get('target_country');
  const office = get('office_country');
  const scope = get('scope')?.value;
  const signals = countrySignals(pages);
  const agrees = (c) => signals.some((s) => s.country === c) || office?.value === c;
  if (target && (target.origin === 'found' || target.confidence === 'high' || agrees(target.value))) return target;
  const inferred = (country, source) => ({ field: 'target_country', value: country, sourceUrl: source.sourceUrl || source.url, evidence: source.evidence, confidence: 'medium', origin: 'inferred', checkedAt: now });
  const local = scope === 'local' || scope === 'local_and_national';
  const domain = signals.find((s) => s.kind === 'domain');
  if (office && (local || (scope !== 'international' && office.confidence === 'high') || domain?.country === office.value || (scope !== 'international' && agrees(office.value) && signals.some((s) => s.country === office.value)))) return inferred(office.value, office);
  const countries = new Set(signals.map((s) => s.country));
  if (countries.size === 1 && scope !== 'international') return inferred([...countries][0], signals[0]);
  return null;
}

/** What code can add without guessing: the page's own language, and the office city of a business that serves people there,
 * or whose owner chose Local for the project. */
export function completeFacts(facts, pages, { now = new Date(), localChosen = false } = {}) {
  const get = (f) => facts.find((x) => x.field === f);
  const out = [...facts];
  const home = pages[0];
  const lang = home?.lang?.slice(0, 2).toLowerCase();
  if (!get('language') && LANG.test(lang || '')) out.push({ field: 'language', value: lang, sourceUrl: home.url, evidence: `lang="${home.lang}"`, confidence: 'high', origin: 'found', checkedAt: now });
  const office = get('office_city');
  if (!get('main_target_city') && office && (localChosen || ['local', 'local_and_national'].includes(get('scope')?.value))) out.push({ ...office, field: 'main_target_city', origin: 'inferred', confidence: 'medium' });
  const country = decideCountry(out, pages, { now });
  return { facts: [...out.filter((f) => f.field !== 'target_country'), ...(country ? [country] : [])], country };
}

export default { checkFacts, completeFacts, decideCountry, countrySignals, fold, FIELDS, LISTS, SINGLE, SCOPES };
