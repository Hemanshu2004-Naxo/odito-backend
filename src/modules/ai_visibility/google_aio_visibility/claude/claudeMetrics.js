/**
 * Claude metrics of ONE run, computed ONLY from the persisted `claude` part of its evidence documents (never from the frontend, never
 * from in-memory counters). Same rules as the Google AI Overview metrics: every rate states its denominator, and missing evidence is
 * excluded from the denominator instead of being counted as "no".
 *
 *   brandMention     answers naming the brand        / answers that could be analysed (they have text)
 *   websiteCitation  answers citing the owned host   / answers whose source links could be inspected (web search returned annotations)
 *   uniqueCitedPages DISTINCT normalised owned URLs across the run (citation occurrences are reported apart)
 * A rate is null when its denominator is 0 ("cannot be computed"), never 0. Claude always answers, so there is no "AI Overview
 * appearance" figure here: the unit is the answered question.
 */

export const CLAUDE_METRICS_SCHEMA_VERSION = 1;

const rate = (n, d) => (d > 0 ? Math.round((n / d) * 10_000) / 10_000 : null);
const round6 = (n) => Math.round(n * 1e6) / 1e6;

/**
 * @param {object[]} docs  evidence documents of ONE run
 * @param {{competitors?:string[], brandMatchReliable?:boolean}} target
 * @param {{costUnit?:string}} [opts]
 * @returns {object|null} null when no question of the run was asked to Claude
 */
export function computeClaudeMetrics(docs, target = {}, { costUnit = 'USD' } = {}) {
  const asked = (docs || []).filter((d) => d.claude && d.claude.status);
  if (!asked.length) return null;
  const planned = asked.length;
  const succeeded = asked.filter((d) => d.claude.status === 'succeeded');
  const failed = asked.filter((d) => d.claude.status === 'failed').length;
  const skipped = asked.filter((d) => d.claude.status === 'skipped').length;
  const settled = succeeded.length + failed + skipped;

  const analysed = succeeded.filter((d) => d.claude.analysis?.contentStatus === 'analysed');
  const mentioned = analysed.filter((d) => d.claude.analysis?.mention?.mentioned === true);
  // A look-alike name is neither a yes nor a no: shown apart, not in the score.
  const possible = analysed.filter((d) => d.claude.analysis?.mention?.status === 'possible').length;
  const scored = analysed.length - possible;
  const ambiguous = analysed.filter((d) => d.claude.analysis?.mention?.status === 'ambiguous').length;
  const inspected = succeeded.filter((d) => d.claude.analysis?.referencesStatus === 'available');
  const citing = inspected.filter((d) => d.claude.analysis?.ownedCited === true);

  const pages = new Set();
  let occurrences = 0;
  for (const d of citing) {
    for (const p of d.claude.analysis.ownedPages || []) pages.add(p);
    occurrences += d.claude.analysis.ownedCitationCount || 0;
  }

  const names = (target.competitors || []).filter(Boolean);
  const competitors = names.map((name) => {
    const per = (d) => (d.claude.analysis?.competitors || []).find((c) => c.name === name);
    const mentionedIn = analysed.filter((d) => per(d)?.mentioned === true);
    const citedIn = inspected.filter((d) => per(d)?.cited === true);
    return {
      name,
      mentions: { count: mentionedIn.length, denominator: analysed.length, rate: rate(mentionedIn.length, analysed.length), questionIds: mentionedIn.map((d) => d.questionId) },
      citations: { count: citedIn.length, denominator: inspected.length, rate: rate(citedIn.length, inspected.length), questionIds: citedIn.map((d) => d.questionId) },
    };
  });

  let amount = 0;
  let known = 0;
  let unknownCount = 0;
  for (const d of succeeded) {
    if (typeof d.claude.cost === 'number') { amount += d.claude.cost; known += 1; } else unknownCount += 1;
  }
  // A failed request may also have been billed; its cost is unknown unless the provider said so.
  for (const d of asked.filter((x) => x.claude.status === 'failed')) if (typeof d.claude.cost === 'number') { amount += d.claude.cost; known += 1; }

  const webSearchCalls = succeeded.reduce((t, d) => t + (d.claude.usage?.webSearchCalls || 0), 0);

  const limitations = [];
  if (target.brandMatchReliable === false) limitations.push('BRAND_NAME_UNRELIABLE');
  if (!names.length) limitations.push('NO_KNOWN_COMPETITORS');
  if (succeeded.length > inspected.length) limitations.push('SOME_ANSWERS_HAVE_NO_SOURCE_LINKS');

  return {
    schemaVersion: CLAUDE_METRICS_SCHEMA_VERSION,
    model: succeeded.find((d) => d.claude.modelName)?.claude.modelName ?? null,
    questions: { planned, answered: succeeded.length, failed, skipped, pending: Math.max(0, planned - settled) },
    partial: succeeded.length < planned,
    brandMention: { count: mentioned.length, ambiguous, possible, denominator: scored, rate: target.brandMatchReliable === false ? null : rate(mentioned.length, scored) },
    websiteCitation: { count: citing.length, denominator: inspected.length, rate: rate(citing.length, inspected.length), excluded: succeeded.length - inspected.length },
    uniqueCitedPages: { count: pages.size, pages: [...pages], citationOccurrences: occurrences },
    competitors,
    webSearchCalls,
    cost: { amount: known > 0 ? round6(amount) : null, unit: known > 0 ? costUnit : null, unknownCount },
    limitations,
  };
}

export default { computeClaudeMetrics, CLAUDE_METRICS_SCHEMA_VERSION };
