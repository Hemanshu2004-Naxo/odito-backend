import { findMentions } from '../../shared/services/brandMatchingService.js';

/**
 * Where Claude's web search is told to search from. DataForSEO accepts only these countries for `web_search_country_iso_code`
 * (docs.dataforseo.com/v3/ai_optimization/claude/llm_responses/live, checked 2026-12-29). For any other country neither the country nor
 * the city is sent and the answer is labelled "Claude location not set": a neighbouring country is never used instead.
 */
export const CLAUDE_COUNTRIES = new Set([
  'AR', 'AT', 'AU', 'BE', 'BR', 'CA', 'CH', 'CL', 'CN', 'DE', 'DK', 'ES', 'FI', 'FR', 'GB', 'HK', 'ID', 'IN', 'IT', 'JP', 'KR', 'MX', 'MY',
  'NL', 'NO', 'NZ', 'PH', 'PL', 'PT', 'RU', 'SA', 'SE', 'TR', 'TW', 'US', 'ZA',
]);

/** The provider's country code for this market, or null when Claude's location cannot be set. */
export function claudeCountry(iso) {
  const code = typeof iso === 'string' ? iso.trim().toUpperCase() : '';
  return CLAUDE_COUNTRIES.has(code) ? code : null;
}

/**
 * The city of a CITY question, else null. The wording decides: the first confirmed target city the text names. A question about an area
 * the business serves ("in Andheri") belongs to the main target city.
 */
export function cityForQuestion(question, market) {
  if (question?.level) return question.level === 'city' ? (question.location || null) : null; // automatic questions say it themselves
  const text = question?.text || '';
  const named = (place) => Boolean(place) && findMentions(text, [place]).length > 0;
  const cities = [market?.city, ...(market?.targetCities || [])].filter(Boolean);
  const city = cities.find(named);
  if (city) return city;
  // `targetCities` is missing on a run prepared before it was recorded: its place could be another city, so nothing is assumed.
  return Array.isArray(market?.targetCities) && named(question?.location) ? (market.city || null) : null;
}

/** What was really sent, read from the stored request. null = no request is stored (not answered), so nothing is known. */
export function claudeLocationOf(request) {
  if (!request) return null;
  const country = request.web_search_country_iso_code ?? null;
  return { set: Boolean(country), country, city: request.web_search_city ?? null };
}

export default { CLAUDE_COUNTRIES, claudeCountry, cityForQuestion, claudeLocationOf };
