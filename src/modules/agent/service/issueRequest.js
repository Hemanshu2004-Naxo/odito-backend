/**
 * The first chat message for "Fix with AI" on an On-Page issue, written by the server (the WordPress plugin's button).
 * Same wording as the dashboard's agentRequestForIssue (frontend components/dashboard/issues/onPageModel.js): change both
 * together, except that this one also names the kind of fix: some audit titles ("Missing Organization or LocalBusiness schema")
 * do not name it in words the cost plan recognises, and the run would then get every tool. Titles come from Odito's own audit rows and pages are paths, never text a client sent.
 */
export const REQUEST_MAX = 1000; // the agent's custom request limit (characters)
const STEP_BY_STEP = 'Start with the first one only. Then tell me how many are left and ask me before doing the next one.';
const SITE_WIDE = 'This is one site-wide fix: check all of these pages together, then propose it once for every page.';

const pathOf = (url) => { try { const u = new URL(url); return `${u.pathname}${u.search}` || '/'; } catch { return String(url); } };

/** "Organization schema through Rank Math (...)" -> "Organization schema". */
export const fixName = (capability) => (capability?.label || 'SEO fix').split(/ through | \(/)[0];

/** @param {{ title: string, fix?: string|null, urls?: string[], totalPages?: number, scope?: 'page'|'site' }} issue */
export function buildIssueRequest({ title, fix = null, urls = [], totalPages = 0, scope = 'page' }) {
  const paths = [...new Set(urls.map(pathOf))];
  const total = Math.max(totalPages || 0, paths.length);
  const head = `Please help me fix this On-Page issue on my site: "${String(title || 'Issue').trim()}"${fix ? ` (${fix})` : ''}.`;
  const tail = scope === 'site'
    ? `${SITE_WIDE} Show me what will change before anything changes.`
    : `Look at each page first, then suggest the fix so I can approve it before anything changes. ${total > 1 ? STEP_BY_STEP : ''}`.trim();
  const build = (n) => {
    if (!paths.length) return `${head}\n\n${tail}`;
    const lines = paths.slice(0, n).map((p) => `• ${p === '/' ? '/ (home page)' : p}`);
    if (total > n) lines.push(`• and ${total - n} more`);
    return `${head}\n\n${total === 1 ? 'Page' : 'Pages'}:\n${lines.join('\n')}\n\n${tail}`;
  };
  for (let n = Math.min(paths.length, 10); n >= 1; n -= 1) {
    const text = build(n);
    if (text.length <= REQUEST_MAX) return text;
  }
  return build(1).slice(0, REQUEST_MAX);
}

export default { buildIssueRequest, REQUEST_MAX };
