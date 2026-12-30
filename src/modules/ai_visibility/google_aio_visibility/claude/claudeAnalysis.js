import { analyzeOverview } from '../analysis/overviewAnalysis.js';
import { hostBelongsTo } from '../analysis/ownNames.js';

/**
 * Brand / domain / competitor analysis of ONE Claude answer. Pure. It is the same analysis as for a Google AI Overview, on the same
 * definitions, so the two platforms are directly comparable:
 *   mention   the business is NAMED in the answer (links are masked first; boundary-aware matching; business name + reliable aliases)
 *   citation  at least one source URL's HOST is the verified owned host (parsed hostnames only; subdomains are not owned unless listed)
 * A markdown link whose text is the business name counts as a mention of the text, and its URL counts only as a source if Claude
 * also returned it as an annotation.
 */

export const CLAUDE_ANALYSIS_VERSION = 'claude_analysis_v1';

/**
 * @param {{text:string|null, markdown:string|null, references:object[]}} answer  from claudeResponseParser.parseClaudeResponse
 * @param {object} target  the run's measurement target (brandNames, competitors, targetHost, ownedHosts ...)
 */
export function analyzeClaudeResponse(answer, target) {
  const base = analyzeOverview({ text: answer.text || answer.markdown, markdown: null, references: answer.references }, target);
  const found = Array.isArray(answer.searchResults) ? answer.searchResults : null; // null = not recorded
  const calls = answer.usage?.webSearchCalls;
  const ownFound = found ? found.some((p) => p?.host && hostBelongsTo(p.host, target.ownedHosts)) : null;
  return {
    ...base,
    analysisVersion: CLAUDE_ANALYSIS_VERSION,
    // false = Claude answered from memory: that is "no search", not "website not cited".
    searched: base.references.length || found?.length || calls > 0 ? true : calls === 0 ? false : null,
    // The website was among the pages Claude found, but it is not among the sources it cites.
    retrievedNotCited: ownFound === null ? null : ownFound && base.ownedCited !== true,
  };
}

export default { analyzeClaudeResponse, CLAUDE_ANALYSIS_VERSION };
