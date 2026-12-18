/**
 * Reverify verdicts (pure). An applied issue is verified only when the audit rule that raised it passes on a fresh
 * crawl of the page (plan doc section 6, decision 3) AND the page still carries what Odito wrote.
 *
 * The crawler does not bypass CDN / page caches, while the collector's live reading does. So before a failing rule
 * is held against a fix, `crawlSawWrites` checks the crawler's own stored copy: if that copy lacks the written values
 * the crawler was served an older page, and the verdict is "unverifiable" (check again later), never a rollback.
 */
import { verifyUnits } from '../executor/executor.js';
import { isTemplateHeadingIssue } from '../rules/engine.js';

/** The open audit rows of the rule behind this record's issue. Template-heading rows belong to a separate, manual issue. */
export function auditVerdict(auditIssues, { ruleId, issueKey }) {
  const open = (auditIssues || []).filter((row) => row?.rule_id === ruleId && (issueKey === 'heading_hierarchy_template' || !isTemplateHeadingIssue(row)));
  return { passed: open.length === 0, open: open.map((row) => String(row.issue_message || row.data_path || row.rule_id).slice(0, 200)) };
}

/** Did the crawler's copy carry this record's written values? Headings are matched by text + level (no block paths there). */
export function crawlSawWrites(units, crawledPage) {
  if (!crawledPage) return { saw: false, missing: ['the crawl stored no copy of the page'] };
  if (crawledPage.fresh === false) return { saw: false, missing: ['the crawl did not replace its stored copy of the page'] };
  const facts = { rendered: { graph: crawledPage.graph || [], signals: { heading_outline: crawledPage.headings || [] } }, content: { headings: [] } };
  const byText = (units || []).map((u) => (u.kind === 'headings' ? { ...u, adapter: 'crawled_copy' } : u));
  const v = verifyUnits(byText, facts);
  return { saw: v.status === 'verified', missing: v.reasons };
}

/**
 * One record's verdict on a fresh crawl + a fresh cache-bypassing reading.
 * @returns {{ status: 'verified'|'failed'|'unverifiable', reasonCode: string|null, reasons: string[], fields: object[] }}
 */
export function recordVerdict(record, { auditIssues, crawledPage, liveFacts }) {
  const units = record.target?.units || [];
  const live = verifyUnits(units, liveFacts);
  const audit = auditVerdict(auditIssues, { ruleId: record.target?.ruleId, issueKey: record.target?.issueKey });
  const auditField = { field: `audit rule ${record.target?.ruleId}`, expected: 'pass', actual: audit.passed ? 'pass' : `still raised: ${audit.open.join(' | ')}`.slice(0, 300), ok: audit.passed };
  const fields = [...live.fields, auditField];
  if (live.status !== 'verified') {
    return { status: 'failed', reasonCode: 'WRITE_NOT_ON_PAGE', reasons: live.reasons, fields };
  }
  if (audit.passed) return { status: 'verified', reasonCode: null, reasons: [], fields };
  const seen = crawlSawWrites(units, crawledPage);
  if (!seen.saw) {
    return {
      status: 'unverifiable', reasonCode: 'CRAWL_SAW_OLDER_COPY', fields,
      reasons: ['The live page has the change, but the crawler was served an older copy of the page (a page or CDN cache). Check again later.', ...seen.missing.slice(0, 3)],
    };
  }
  return { status: 'failed', reasonCode: 'AUDIT_RULE_STILL_FAILS', reasons: [`The audit still raises ${record.target?.ruleId}: ${audit.open.join(' | ')}`.slice(0, 500)], fields };
}

export default { auditVerdict, crawlSawWrites, recordVerdict };
