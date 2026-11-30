/** Performance, accessibility and the AI-search audit (AEO / AISO / GEO). */
import { defineDataset, f } from './define.js';

const PSI = (device) => ({
  [`${device}_performance`]: f(`${device}.performance_score`, 'number', `${device} Lighthouse performance score 0-100`),
  [`${device}_accessibility`]: f(`${device}.accessibility_score`, 'number', `${device} Lighthouse accessibility score`),
  [`${device}_best_practices`]: f(`${device}.best_practices_score`, 'number', `${device} best-practices score`),
  [`${device}_seo`]: f(`${device}.seo_score`, 'number', `${device} Lighthouse SEO score`),
  [`${device}_lcp`]: f(`${device}.lcp.value`, 'number', `${device} Largest Contentful Paint (lab, see ${device}_lcp_unit)`),
  [`${device}_lcp_unit`]: f(`${device}.lcp.unit`, 'string', 'Unit of the timing values', { filter: false, sort: false }),
  [`${device}_fcp`]: f(`${device}.fcp.value`, 'number', `${device} First Contentful Paint (lab)`),
  [`${device}_tbt`]: f(`${device}.tbt.value`, 'number', `${device} Total Blocking Time (lab)`),
  [`${device}_cls`]: f(`${device}.cls.value`, 'number', `${device} Cumulative Layout Shift`),
  [`${device}_speed_index`]: f(`${device}.speed_index.value`, 'number', `${device} Speed Index (lab)`),
});

export default [
  // NOTE: seo_page_performance's speed metrics (score, FCP, LCP, CLS, TBT, SI, TTI) are PLACEHOLDER constants written
  // by the Python worker (performance_desktop.py / performance_mobile.py), not measurements. Only the render-blocking
  // analysis is real, so only it is in the catalog. Real Lighthouse numbers exist for the home page (home_page_speed).
  defineDataset({
    name: 'render_blocking', module: 'performance', page: 'Performance',
    description: 'Render-blocking CSS and JavaScript files found in each page\'s HTML (latest audit), per device. Odito does NOT measure Lighthouse speed for every page: real speed numbers exist only for the home page (home_page_speed). Use this for "which pages load blocking scripts/styles".',
    collection: 'seo_page_performance', projectField: 'projectId', run: { field: 'seo_jobId', orderBy: 'analyzed_at' },
    fields: {
      page_url: f('page_url', 'string', 'Page URL'),
      device: f('device_type', 'string', 'desktop | mobile'),
      blocking_resources: f('render_blocking_analysis.total_blocking_count', 'number', 'Render-blocking CSS + JS files'),
      blocking_css: f('render_blocking_analysis.blocking_css_count', 'number', 'Render-blocking stylesheets'),
      blocking_js: f('render_blocking_analysis.blocking_js_count', 'number', 'Render-blocking scripts'),
      analyzed_at: f('analyzed_at', 'date', 'When analysed'),
    },
    dateField: 'analyzed_at', defaultSort: [{ field: 'blocking_resources', dir: 'desc' }], maxRows: 100,
  }),
  defineDataset({
    name: 'home_page_speed', module: 'performance', page: 'Performance',
    description: 'Real PageSpeed Insights (Lighthouse lab) results for the HOME PAGE on desktop and mobile: category scores 0-100 (performance, accessibility, best practices, SEO) and LCP, FCP, TBT, Speed Index (unit in *_lcp_unit, usually ms) and CLS. One row per stored scan, newest first. This is the only measured speed data in Odito.',
    collection: 'seo_domain_performance', projectField: 'project_id',
    fields: {
      domain: f('domain', 'string', 'Domain'),
      ...PSI('desktop'),
      ...PSI('mobile'),
      tested_at: f('tested_at', 'date', 'When tested'),
    },
    dateField: 'tested_at', defaultSort: [{ field: 'tested_at', dir: 'desc' }], maxRows: 10,
  }),
  defineDataset({
    name: 'accessibility_pages', module: 'accessibility', page: 'Accessibility',
    description: 'Accessibility per page from the latest audit (real browser): axe rule violations and passes, keyboard checks (focus trap, elements without a visible focus outline, unreachable elements, small click targets), images without alt text and the page language. Use for "pages with the most accessibility errors".',
    collection: 'seo_headless_data', projectField: 'projectId', run: { field: 'jobId', orderBy: 'scannedAt' },
    fields: {
      url: f('url', 'string', 'Page URL'),
      axe_violations: f('axeViolationCount', 'number', 'axe rules violated'),
      axe_passes: f('axePassedCount', 'number', 'axe rules passed'),
      focus_trap: f('keyboard_analysis.focus_trap_detected', 'boolean', 'Keyboard focus gets trapped'),
      missing_focus_outline: f('keyboard_analysis.missing_focus_outline', 'number', 'Elements with no visible focus'),
      unreachable_elements: f('keyboard_analysis.unreachable_elements', 'number', 'Elements not reachable by keyboard'),
      small_click_targets: f('keyboard_analysis.small_click_targets', 'number', 'Click targets that are too small'),
      images_without_alt: f('domMetrics.imagesWithoutAlt', 'number', 'Images without alt text'),
      lang: f('domMetrics.lang', 'string', 'html lang attribute'),
      status_code: f('statusCode', 'number', 'HTTP status'),
      scanned_at: f('scannedAt', 'date', 'When scanned'),
    },
    dateField: 'scanned_at', defaultSort: [{ field: 'axe_violations', dir: 'desc' }], maxRows: 100,
  }),
  defineDataset({
    name: 'accessibility_violations', module: 'accessibility', page: 'Accessibility',
    description: 'One row per axe accessibility rule violated on a page (latest audit): rule id, impact (critical/serious/moderate/minor), description, how many elements, and WCAG tags. Summarize by rule (count, sum elements) for "most common accessibility errors".',
    collection: 'seo_headless_data', projectField: 'projectId', run: { field: 'jobId', orderBy: 'scannedAt' }, unwind: 'axeViolations',
    fields: {
      url: f('url', 'string', 'Page URL'),
      rule: f('axeViolations.id', 'string', 'axe rule id, e.g. color-contrast'),
      impact: f('axeViolations.impact', 'string', 'critical | serious | moderate | minor'),
      description: f('axeViolations.description', 'string', 'What the rule checks', { text: true, sort: false }),
      elements: f('axeViolations.nodes', 'number', 'Elements failing on this page'),
      tags: f('axeViolations.tags', 'array', 'WCAG tags', { sort: false }),
      scanned_at: f('scannedAt', 'date', 'When scanned'),
    },
    dateField: 'scanned_at', defaultSort: [{ field: 'elements', dir: 'desc' }], maxRows: 100,
  }),
  defineDataset({
    name: 'ai_search_issues', module: 'ai_search', page: 'AEO / AISO / GEO',
    description: 'AI-search audit rule failures per page from the latest AI audit: hub (aeo = answer engines, aiso = AI search optimisation, geo = local/entity), card, rule id, severity, title and recommendation. Summarize by hub/severity/rule_id; use for "why is my AEO score low".',
    collection: 'ai_issues', projectField: 'project_id', run: { field: 'job_id', orderBy: 'created_at' },
    fields: {
      url: f('url', 'string', 'Page (empty for site-wide)'),
      hub: f('hub', 'string', 'aeo | aiso | geo'),
      card: f('card', 'string', 'Group within the hub'),
      rule_id: f('rule_id', 'string', 'Rule id'),
      severity: f('severity', 'string', 'critical | high | medium | low'),
      title: f('issue_title', 'string', 'Issue title', { text: true, sort: false }),
      recommendation: f('recommendation', 'string', 'Recommended fix', { text: true, filter: false, sort: false }),
      created_at: f('created_at', 'date', 'When found'),
    },
    dateField: 'created_at', defaultSort: [{ field: 'severity', dir: 'asc' }], maxRows: 100,
  }),
  defineDataset({
    name: 'ai_search_page_scores', module: 'ai_search', page: 'AEO / AISO / GEO',
    description: 'AI-search rule results per page from the latest AI audit: rules passed, failed, skipped and the pass rate (0-1). Use for "which pages are least ready for AI answers".',
    collection: 'ai_scores', projectField: 'project_id', run: { field: 'job_id', orderBy: 'scored_at' },
    fields: {
      url: f('url', 'string', 'Page URL'),
      pass_rate: f('summary.overall_pass_rate', 'number', 'Share of rules passed, 0-1'),
      rules_passed: f('summary.total_passed', 'number', 'Rules passed'),
      rules_failed: f('summary.total_failed', 'number', 'Rules failed'),
      rules_skipped: f('summary.total_skipped', 'number', 'Rules skipped'),
      scored_at: f('scored_at', 'date', 'When scored'),
    },
    dateField: 'scored_at', defaultSort: [{ field: 'pass_rate', dir: 'asc' }], maxRows: 100,
  }),
  defineDataset({
    name: 'ai_search_scores', module: 'ai_search', page: 'AEO / AISO / GEO',
    description: 'Site-level AI-search hub scores (0-100) per AI audit, newest first: AEO, AISO and GEO, and pages scored. Use limit 1 for the current scores, more rows for the trend.',
    collection: 'ai_projects', projectField: 'project_id',
    fields: {
      aeo_score: f('hubs.aeo.score', 'number', 'AEO score 0-100'),
      aiso_score: f('hubs.aiso.score', 'number', 'AISO score 0-100'),
      geo_score: f('hubs.geo.score', 'number', 'GEO score 0-100'),
      pages_scored: f('pages_scored', 'number', 'Pages scored'),
      computed_at: f('computed_at', 'date', 'When computed'),
    },
    dateField: 'computed_at', defaultSort: [{ field: 'computed_at', dir: 'desc' }], maxRows: 20,
  }),
]
