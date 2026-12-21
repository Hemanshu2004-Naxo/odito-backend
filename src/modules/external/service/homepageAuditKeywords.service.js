import HomepageAudit from '../model/HomepageAudit.js';

/**
 * Quick Audit page-1 keywords, kept on the audit (snapshot.top_keywords).
 *
 * The domain comes from the STORED audit, never from the caller, so this cannot be used to look up any other site.
 * Once saved, later calls for the same audit are answered from the audit without a provider call (one paid call per audit at most).
 * Used by GET /external/homepage-audit/:id/keywords and by the automatic video start (which needs the keywords saved before it renders).
 *
 * @param {string} auditId
 * @param {string|null} address - confirmed business address; its country picks the market, else the domain's ccTLD
 * @returns {Promise<object|null>} the saved { target, market, fetchedAt, result }, or null when the audit does not exist
 * @throws an error with .code INVALID_TARGET when the audit URL is not a domain; provider errors pass through with their .code
 */
export async function ensureHomepageAuditKeywords(auditId, address = null) {
  const audit = await HomepageAudit.findById(auditId, { url: 1, 'snapshot.top_keywords': 1 }).lean();
  if (!audit) return null;
  if (audit.snapshot?.top_keywords?.result) return audit.snapshot.top_keywords;

  const { normalizeTargetDomain } = await import('../../dataforseo-api/shared/targetDomain.js');
  const { resolveQuickAuditMarket } = await import('../../dataforseo-api/domain_overview/validator/domainOverviewValidation.js');
  const { getPageOneKeywords } = await import('../../dataforseo-api/domain_overview/service/domainOverviewService.js');

  let domain;
  try {
    domain = normalizeTargetDomain(audit.url);
  } catch {
    const err = new Error('Keyword rankings need a domain name (not an IP address or localhost).');
    err.code = 'INVALID_TARGET';
    throw err;
  }
  const safeAddress = typeof address === 'string' ? address.slice(0, 300) : null;
  const market = resolveQuickAuditMarket({ domain, address: safeAddress });

  const out = await getPageOneKeywords({ domain, market });
  const data = {
    target: domain,
    market,
    fetchedAt: out.fetchedAt ?? new Date(),
    result: out.payload,
  };
  // A PDF generated before the keywords arrived would be served from its cache without them: drop it so the next export includes them.
  await HomepageAudit.updateOne({ _id: auditId }, { $set: { 'snapshot.top_keywords': data }, $unset: { pdf: '' } });
  return data;
}

export default ensureHomepageAuditKeywords;
