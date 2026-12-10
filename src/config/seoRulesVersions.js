/**
 * User-facing notes for on-page SEO rule versions.
 *
 * The version itself is owned by the python auditor (python_workers/shared/seo_rules_version.py,
 * SEO_RULES_VERSION). Every version listed there must have an entry here; seoRulesVersions.test.js
 * checks that.
 */
export const CURRENT_SEO_RULES_VERSION = '2026-12-10.2';

export const SEO_RULES_VERSIONS = Object.freeze({
  '2026-12-10.1': {
    date: '2026-12-10',
    summary:
      'Author, author photo, heading and schema-type checks now look at what visitors see: ' +
      'a visible author box with a real photo and bio (schema alone no longer passes), headings in the ' +
      'main content only (template headings are a separate low-priority issue), and only the page’s own ' +
      'schema type (one issue that lists every wrong type).',
    minSignalsVersion: 1,
  },
  '2026-12-10.2': {
    date: '2026-12-10',
    summary:
      'The crawler now reads each page’s structured data (JSON-LD) correctly. Before, it was lost during ' +
      'crawling, so author, FAQ, breadcrumb and structured-data checks could report schema as missing when it was there.',
    minSignalsVersion: 2,
  },
});

/** page_structure_signals.version a page needs for the current rules (pages below keep older checks). */
export const REQUIRED_SIGNALS_VERSION = SEO_RULES_VERSIONS[CURRENT_SEO_RULES_VERSION].minSignalsVersion;

/** How long after a rules update the note stays visible when every page already uses the new rules. */
export const RULES_NOTICE_DAYS = 45;

/**
 * Builds the "audit rules updated" note, or null when there is nothing to say.
 * @param {{ pagesTotal: number, pagesNeedingRecrawl: number, now?: Date }} counts
 */
export function buildRulesNotice({ pagesTotal, pagesNeedingRecrawl, now = new Date() }) {
  const entry = SEO_RULES_VERSIONS[CURRENT_SEO_RULES_VERSION];
  if (!entry) return null;
  const recent = Object.entries(SEO_RULES_VERSIONS)
    .filter(([, v]) => (now.getTime() - new Date(`${v.date}T00:00:00Z`).getTime()) / 86_400_000 <= RULES_NOTICE_DAYS)
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([version, v]) => ({ version, date: v.date, summary: v.summary }));
  const ageDays = (now.getTime() - new Date(`${entry.date}T00:00:00Z`).getTime()) / 86_400_000;
  const stale = Math.max(0, Math.min(pagesNeedingRecrawl || 0, pagesTotal || 0));
  if (ageDays > RULES_NOTICE_DAYS && stale === 0) return null;
  return {
    version: CURRENT_SEO_RULES_VERSION,
    date: entry.date,
    summary: entry.summary,
    // Every update still inside the notice window, newest first (the current one included).
    changes: recent.length ? recent : [{ version: CURRENT_SEO_RULES_VERSION, date: entry.date, summary: entry.summary }],
    pagesNeedingRecrawl: stale,
    pagesTotal: pagesTotal || 0,
  };
}
