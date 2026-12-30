import { fold } from './factRules.js';
import { looksLikeInstruction, containsUrlLike } from '../shared/utils/text.js';
import { normalizeBusinessProfile, deriveDomainAliases } from '../shared/services/businessProfileService.js';

/** Six kinds of question, one of each. `intent` is the older name the question screens group by. */
export const TYPES = Object.freeze({
  best_provider: 'local_discovery', service: 'discovery', problem: 'problem_solving', comparison: 'comparison', requirement: 'specific_requirements', price: 'buying_decision',
});
export const TYPE_NAMES = Object.freeze(Object.keys(TYPES));
export const QUESTION_COUNT = Object.freeze({ min: 3, max: 6 });
const CITY_TYPES = new Set(['best_provider', 'service', 'price']); // asked about the city when a business serves both its city and the country
const MAX_LENGTH = 300; // the providers accept 500; a real customer question is far shorter

const nameIn = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'region', fallback: 'none' }).of(code) || null; } catch { return null; } };
const SHORT = { US: ['us', 'u s', 'usa', 'america'], GB: ['uk', 'u k', 'britain'], AE: ['uae', 'u a e', 'emirates'] };
const THE = new Set(['US', 'GB', 'AE', 'NL', 'PH', 'CZ']);

/**
 * Where each type is asked. The customer's own choice for the project decides: local = its city, national = the country. Only when nothing
 * was chosen does the website decide: a local business its city, one that also serves the whole country half and half, others the country.
 * Without a known city it is always the country.
 */
export function planMarkets({ project, scope, social = null }) {
  // Read as a local business so the target city is resolved by the same rules (customer's own city first) as everywhere else.
  const local = normalizeBusinessProfile({ project: { ...project, seo_scope: 'local' }, socialProfile: social });
  const { countryCode } = local.market;
  if (!countryCode) return null;
  const city = local.warnings.includes('location_conflict') ? null : local.market.city;
  const own = project.seo_scope === 'local' || project.seo_scope === 'national' ? project.seo_scope : scope;
  const split = !city || own === 'national' || own === 'international' ? 'country' : own === 'local' ? 'city' : 'both';
  const language = local.market.language.slice(0, 2);
  const inEnglish = nameIn(countryCode, 'en') || countryCode;
  const countryName = language === 'en' ? `${THE.has(countryCode) ? 'the ' : ''}${inEnglish}` : nameIn(countryCode, language) || inEnglish;
  const levelOf = (type) => (split === 'both' ? (CITY_TYPES.has(type) ? 'city' : 'country') : split);
  return {
    split, language, countryCode, countryName, city: split === 'country' ? null : city, state: split === 'country' ? null : local.market.state,
    countryWords: [...new Set([inEnglish, nameIn(countryCode, language), ...(SHORT[countryCode] || [])].filter(Boolean).map(fold))],
    levels: Object.fromEntries(TYPE_NAMES.map((t) => [t, levelOf(t)])),
  };
}

const GENERIC = new Set('the and for of in clinic clinics hospital centre center group company agency services service solutions store shop restaurant cafe café hotel hotels studio digital global online international eye care dental medical teas tea foods school academy partners consulting technologies technology software systems labs home house london houston mumbai'.split(' '));

/** Words that would give the business away: its name, its address, distinctive parts of its name, and its own product names. */
export function forbiddenWords(profile) {
  const names = [profile.business.name, ...(profile.business.aliases || [])].filter(Boolean);
  const host = profile.website?.targetHost?.replace(/^www\./, '') || '';
  const kind = new Set(fold(`${profile.business.industry || ''}`).split(' '));
  const out = new Set(names.map(fold));
  if (host) { out.add(fold(host)); out.add(fold(host.split('.')[0])); for (const a of deriveDomainAliases(names[0], host)) out.add(fold(a)); }
  for (const w of names.flatMap((n) => fold(n).split(' '))) if (w.length >= 4 && !GENERIC.has(w) && !kind.has(w)) out.add(w);
  // "ERP software (ERPNext)": what stands in brackets is the product's own name.
  for (const s of profile.business.services) for (const m of s.matchAll(/\(([^)]+)\)/g)) out.add(fold(m[1]));
  return [...out].filter((w) => w.length >= 3);
}

/** What the writer may use, numbered. Services that carry the business's own names are cut back to the general part or left out. */
export function factList(profile, forbidden) {
  const c = profile.confirmed || {};
  const safe = (v) => { const plain = v.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim(); const f = ` ${fold(plain)} `; return plain && !forbidden.some((w) => f.includes(` ${w} `)) ? plain : null; };
  const rows = [];
  const add = (kind, values) => { for (const v of values) { const s = safe(v); if (s) rows.push({ kind, value: s }); } };
  add('kind of business', [profile.business.industry].filter(Boolean));
  add('service', profile.business.services);
  add('customer', c.customerTypes || []);
  add('customer problem', c.customerProblems || []);
  add('customer requirement', c.requirements || []);
  add('buying condition', c.buyingRequirements || []);
  return rows;
}

const CLAIM = /\b(free|gratis|gratuit\p{L}*|kostenlos\p{L}*|guarantee\p{L}*|24 7|same day|certified|accredited|licensed|insured|cheap\p{L}*|emergency|award\p{L}*|luxury|premium)\b/gu;
const STOP = new Set('the a an in for of to and is are what which who how do does i my can that with me near de la el en para que y los las un una con der die das und in für von ist welche le les des une pour et il di per che'.split(' '));
const words = (s) => new Set(fold(s).split(' ').filter((w) => w && !STOP.has(w)));
/** Two questions that ask the same thing in slightly different words. */
export const tooSimilar = (a, b) => { const x = words(a); const y = words(b); const both = [...x].filter((w) => y.has(w)).length; return both / new Set([...x, ...y]).size > 0.6; };
const names = (text, place) => { const t = ` ${fold(text)} `; const p = fold(place); return t.includes(` ${p} `) || (p.length > 6 && t.includes(` ${p.slice(0, -2)}`)); };

/** Every automatic check code can make. Returns the reasons a question is refused ([] = fine). */
export function checkQuestion(q, { market, forbidden, facts }) {
  const text = String(q?.question || '').trim();
  const out = [];
  if (!TYPE_NAMES.includes(q?.type)) return ['UNKNOWN_TYPE'];
  const count = text.split(/\s+/).length;
  const noSpaces = /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/.test(text);
  if (text.length < 12 || text.length > MAX_LENGTH || (!noSpaces && (count < 5 || count > 30)) || !/[?？؟]$/.test(text) || (text.match(/[?？؟]/g) || []).length > 1) out.push('SHAPE');
  if (looksLikeInstruction(text) || containsUrlLike(text)) out.push('NOT_ALLOWED_TEXT');
  const f = ` ${fold(text)} `;
  if (forbidden.some((w) => f.includes(` ${w} `) || (w.length >= 6 && f.replace(/ /g, '').includes(w.replace(/ /g, ''))))) out.push('NAMES_THE_BUSINESS');
  const level = market.levels[q.type];
  const hasCountry = market.countryWords.some((w) => names(text, w));
  const hasCity = market.city ? names(text, market.city) : false;
  if (level === 'city' && !hasCity) out.push('PLACE_MISSING');
  if (level === 'country' && !hasCountry) out.push('PLACE_MISSING');
  if (level === 'country' && hasCity) out.push('WRONG_PLACE');
  const used = Array.isArray(q.facts_used) ? q.facts_used.filter((n) => Number.isInteger(n) && facts[n - 1]) : [];
  if (!used.length) out.push('NO_FACTS');
  const basis = fold(used.map((n) => facts[n - 1].value).join(' '));
  if ((fold(text).match(CLAIM) || []).some((w) => !basis.includes(w))) out.push('CLAIM_NOT_IN_PROFILE');
  // An exact price or amount points at one business ("free shipping over $49").
  if (/[$€£₹¥]\s?\d|\d\s?(?:[$€£₹¥%]|usd|eur|gbp|inr)/i.test(text)) out.push('TOO_SPECIFIC');
  if ((text.match(/\d+/g) || []).some((n) => !basis.includes(n))) out.push('NUMBER_NOT_IN_PROFILE');
  return out;
}

export default { TYPES, TYPE_NAMES, QUESTION_COUNT, planMarkets, forbiddenWords, factList, checkQuestion, tooSimilar };
