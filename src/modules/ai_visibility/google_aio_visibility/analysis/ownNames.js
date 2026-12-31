import { assessNameReliability, normalizeForMatching } from '../../shared/services/brandMatchingService.js';
import { maskCitationMarkup } from '../../shared/services/answerAnalysisService.js';
import { normalizeHost } from '../../shared/services/citationNormalizationService.js';

/**
 * Whether an answer names THIS business (rules v2, code only):
 *   mentioned  its name as whole words (capitals, accents, hyphens, joined words and a possessive s do not matter), or its exact domain
 *              British and American spellings are the same name ("Krishna Eye Centre" for "Krishna Eye Center").
 *              A one-word name also counts when written apart with capitals ("WOW Infotech" for "WOWinfotech").
 *   possible   a look-alike: one letter different ("Infinite Global" for "Infiniite Global"). It becomes "mentioned" only when the same
 *              answer has the business's own domain or street address. Otherwise it is shown and left out of the score.
 */
export const OWN_RULES = 2;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const compact = (s) => s.replace(/ /g, '');
const HOSTS = /(?<![a-z0-9.@-])((?:[a-z0-9-]+\.)+[a-z]{2,})(?![a-z0-9-]|\.[a-z0-9])/gi;

/** The exact domain or a real subdomain of it. Never "contains": infiniteglobal.com and infiniiteglobal.com.evil.io are other sites. */
export function hostBelongsTo(host, ownedHosts) {
  const h = normalizeHost(host);
  return Boolean(h) && (ownedHosts || []).some((o) => { const own = normalizeHost(o); return Boolean(own) && (h === own || h.endsWith(`.${own}`)); });
}

/** One letter added, missing or changed. */
export function oneLetterApart(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const [x, y] = [a.slice(i), b.slice(i)];
  if (x.length === y.length) return x.slice(1) === y.slice(1);
  return x.length > y.length ? x.slice(1) === y : x === y.slice(1);
}

/** Words of business names that are spelled in two ways. A customer types one, an answer writes the other. */
const SPELLINGS = [
  ['center', 'centre'], ['theater', 'theatre'], ['fiber', 'fibre'], ['color', 'colour'], ['tire', 'tyre'], ['jeweler', 'jeweller'], ['jewelry', 'jewellery'],
  ['pediatric', 'paediatric'], ['orthopedic', 'orthopaedic'], ['gynecology', 'gynaecology'], ['esthetic', 'aesthetic'],
];
const spellingsOf = new Map(SPELLINGS.flatMap((pair) => [...pair.map((w) => [w, pair]), ...pair.map((w) => [`${w}s`, pair.map((x) => `${x}s`)])]));
const wordPattern = (word) => (spellingsOf.has(word) ? `(?:${spellingsOf.get(word).join('|')})` : esc(word));

/** The first whole-word match in normalised text: { index, text } with the text as the answer spells it, or null. */
function findName(normalised, name) {
  const words = normalizeForMatching(name).split(' ').filter(Boolean);
  if (!words.length) return null;
  if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/.test(words[0])) {
    const index = compact(normalised).indexOf(words.join(''));
    return index >= 0 ? { index, text: words.join(' ') } : null;
  }
  const m = new RegExp(`(?<![\\p{L}\\p{N}])(${words.map(wordPattern).join(' ?')})s?(?![\\p{L}\\p{N}])`, 'u').exec(normalised);
  return m ? { index: m.index, text: m[1] } : null;
}

/** Position of the first whole-word match in normalised text, or -1. */
export const indexOfName = (normalised, name) => findName(normalised, name)?.index ?? -1;

/** A one-word name written as two or three capitalised words. Capitals are required: "good firms" is not the company Goodfirms. */
function writtenApart(prose, normalised, name) {
  const target = normalizeForMatching(name);
  if (target.includes(' ') || target.length < 8) return null;
  const words = [...prose.matchAll(/[\p{L}\p{N}'’]+/gu)];
  for (let i = 0; i < words.length; i += 1) {
    let end = i;
    let joined = '';
    while (end < words.length && end < i + 3 && /^[\p{Lu}\p{N}]/u.test(words[end][0]) && words[end][0].length >= 3) {
      if (end > i && !/^[ \u00a0-]$/.test(prose.slice(words[end - 1].index + words[end - 1][0].length, words[end].index))) break;
      joined += normalizeForMatching(words[end][0]);
      end += 1;
      if (end - i < 2 || (joined !== target && joined !== `${target}s`)) continue;
      const text = prose.slice(words[i].index, words[end - 1].index + words[end - 1][0].length);
      const index = indexOfName(normalised, text);
      if (index >= 0 && assessNameReliability(text).reliable) return { name: text, index };
    }
  }
  return null;
}

function lookAlike(normalised, name) {
  const target = compact(normalizeForMatching(name));
  if (target.length < 8) return null; // short names have too many one-letter neighbours
  const n = normalizeForMatching(name).split(' ').length;
  const words = [...normalised.matchAll(/\S+/g)];
  for (let i = 0; i < words.length; i += 1) {
    for (const size of n > 1 ? [n, 1] : [n]) {
      const part = words.slice(i, i + size);
      if (part.length < size) continue;
      const found = part.map((w) => w[0]).join('');
      if (oneLetterApart(found, target) && found !== `${target}s`) return { text: part.map((w) => w[0]).join(' '), index: part[0].index };
    }
  }
  return null;
}

/**
 * @param {string} prose
 * @param {{ brandNames: string[], brandMatchReliable?: boolean, competitors?: string[], ownedHosts?: string[], streets?: string[] }} target
 * @param {{ ownCited: boolean }} facts
 */
export function detectOwnName(prose, target, { ownCited = false } = {}) {
  const text = String(prose || '');
  const domainInText = [...text.matchAll(HOSTS)].some((m) => hostBelongsTo(m[1], target.ownedHosts));
  // A website address is not a company name: "infiniiteglobal.com.evil.io" must not match through its first word. A lower-case ending is
  // required, so a missing space ("services.Infiniite Global") is not mistaken for an address. A business named like a domain stays.
  const asName = new Set((target.brandNames || []).map((n) => normalizeForMatching(n)));
  const prose2 = maskCitationMarkup(text).replace(HOSTS, (h) => (/\.[a-z]{2,}$/.test(h) && !asName.has(normalizeForMatching(h)) ? ' '.repeat(h.length) : h));
  let normalised = normalizeForMatching(prose2);
  // A longer name of another company that contains ours ("Apollo Spectra" for "Apollo") is that company, not us.
  for (const c of target.competitors || []) {
    const other = normalizeForMatching(c);
    if (other && (target.brandNames || []).some((n) => ` ${other} `.includes(` ${normalizeForMatching(n)} `) && other !== normalizeForMatching(n))) normalised = ` ${normalised} `.split(` ${other} `).join(` ${'#'.repeat(other.length)} `).trim();
  }
  const names = (target.brandNames || []).filter(Boolean);
  const usable = names.filter((_, i) => !(i === 0 && target.brandMatchReliable === false));
  // The name as we have it, unless the answer spells it differently: then as the answer has it, so its line can be found and shown.
  const asWritten = (name, m) => (compact(m.text) === compact(normalizeForMatching(name)) ? name : m.text);
  const hit = usable.map((name) => { const m = findName(normalised, name); return m && { name: asWritten(name, m), index: m.index }; }).filter(Boolean).sort((a, b) => a.index - b.index)[0];
  const found = hit || usable.map((name) => writtenApart(prose2, normalised, name)).find(Boolean);
  if (found) return { status: 'mentioned', matchedName: found.name, reason: 'NAME', index: found.index };
  const generic = target.brandMatchReliable === false && names[0] && indexOfName(normalised, names[0]) >= 0 ? { text: names[0], index: indexOfName(normalised, names[0]) } : null;
  const near = generic || usable.map((n) => lookAlike(normalised, n)).find(Boolean) || null;
  const address = (target.streets || []).some((s) => indexOfName(normalised, s) >= 0);
  if (domainInText) return { status: 'mentioned', matchedName: near?.text || null, reason: 'DOMAIN_IN_TEXT', index: near?.index ?? null };
  if (near && (ownCited || address)) return { status: 'mentioned', matchedName: near.text, reason: ownCited ? 'LOOK_ALIKE_CONFIRMED_BY_DOMAIN' : 'LOOK_ALIKE_CONFIRMED_BY_ADDRESS', index: near.index };
  if (near) return { status: 'possible', matchedName: near.text, reason: generic ? 'GENERIC_BUSINESS_NAME' : 'LOOK_ALIKE_NAME', index: near.index };
  return { status: 'not_mentioned', matchedName: null, reason: null, index: null };
}

const NOT_A_STREET = /^(January|February|March|April|June|July|August|September|October|November|December|Years?|Clients?|Projects?|Reviews?|United)$/i;
const STREET_WORD = /^\s+(?:[\p{L}'-]+\s+)?(?:st|street|dr|drive|ave|avenue|blvd|boulevard|rd|road|ln|lane|way|pkwy|parkway|hwy|highway|ct|court|pl|place|sq|square|fwy|freeway)\b/iu;

/**
 * "7111 Harwin Dr, Houston, TX" -> "7111 Harwin": house number and the first word of the street, which identifies an address. A postcode with
 * the city or country after it ("TX 77036 United States", "1010 Wien") is shared by thousands of businesses, so a longer number counts
 * only at the start of the text or in front of a street word.
 */
export function streetOf(address) {
  const text = String(address || '');
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])(\d{2,5})\s+((?:[NSEW]\.?\s+)?\p{Lu}[\p{L}'-]{3,})/gu)) {
    if (NOT_A_STREET.test(m[2])) continue;
    const street = STREET_WORD.test(text.slice(m.index + m[0].length));
    const leads = /(?:^|:)\s*$/.test(text.slice(0, m.index));
    if (street || (m[1].length < 4) || (leads && m[1].length === 4)) return `${m[1]} ${m[2]}`;
  }
  return null;
}

export default { OWN_RULES, detectOwnName, hostBelongsTo, indexOfName, oneLetterApart, streetOf };
