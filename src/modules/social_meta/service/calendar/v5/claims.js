/**
 * Calendar v5 - unsupported absolute words are CLAIMS (plan fix 9): "most", "always", "never fails", "guaranteed", "#1",
 * "number one", "best", "every", "all businesses". They are allowed only when the business's own facts use the same word;
 * otherwise the output gets one repair.
 *
 * English only (the words are English). Pure: no AI, no database.
 */

const CLAIMS = [
  { word: 'most', re: /\bmost\b/i },
  { word: 'always', re: /\balways\b/i },
  { word: 'never fails', re: /\bnever\s+fails?\b/i },
  { word: 'guaranteed', re: /\bguarantee(?:d|s)?\b/i },
  { word: '#1', re: /(?:^|[^\p{L}\p{N}])#\s?1(?![\p{N}])/u },
  { word: 'number one', re: /\bnumber\s+(?:one|1)\b|\bno\.\s?1\b/i },
  { word: 'best', re: /\bbest\b/i },
  { word: 'every', re: /\bevery(?:one|body)?\b/i },
  { word: 'all businesses', re: /\ball\s+(?:businesses|companies|brands|clinics|shops|stores|customers)\b/i },
];

/** The claim words in `text` that the business facts do not themselves use. */
export function unsupportedClaims(text, factsText = '') {
  const facts = String(factsText || '');
  const found = [];
  for (const c of CLAIMS) {
    if (c.re.test(String(text || '')) && !c.re.test(facts)) found.push(c.word);
  }
  return found;
}

export const CLAIM_WORDS = Object.freeze(CLAIMS.map((c) => c.word));

export default { unsupportedClaims, CLAIM_WORDS };
