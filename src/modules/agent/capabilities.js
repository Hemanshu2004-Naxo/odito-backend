/**
 * The ONE list of what the AI agent can fix, and how. Everything that says what the agent can do is generated from here:
 *   - the agent's per-run "WHAT YOU CAN FIX" text (capabilityText) and the "fix my issues" task (fixIssuesTaskText)
 *   - GET /api/agent/capabilities -> the On-Page list's "Fix with AI" buttons (only for issues listed here)
 *   - the cost controls' focus for a request about one of these issues (focusForIssueText)
 * Every capability names the agent tools that do it (registry.test.js proves each one exists in TOOL_DEFINITIONS and in its
 * focus's tool list), its scope ('page': one page at a time, the owner is asked before the next; 'site': ONE change for the
 * whole site, one approval, every page verified), the audit issue codes it fixes and the steps for anyone fixing it by hand.
 */
import { organizationManualSteps } from '../external_integration/schemaFix/organizationGuidance.js';
import { AUTHOR_FIX_ISSUE_CODES } from '../author_schema_fix/service/eligibility.js';
import { BRIDGE_CAPABILITY_MIN_VERSIONS } from '../external_integration/service/seoBridgeVersion.js';

export const CAPABILITY_SCOPES = Object.freeze(['page', 'site']);

export const AGENT_CAPABILITIES = Object.freeze([
  {
    key: 'meta_title', label: 'Meta titles', scope: 'page', focus: 'title', platforms: ['wordpress', 'wix'],
    tools: ['propose_meta_title', 'suggest_change'], minBridge: '1.5.0',
    issueCodes: ['title_missing', 'title_too_short', 'title_too_long'],
    manual: 'Edit the page in WordPress and set its SEO title in your SEO plugin\'s box (50-60 characters, the page\'s real topic).',
  },
  {
    key: 'meta_description', label: 'Meta descriptions', scope: 'page', focus: 'meta', platforms: ['wordpress', 'wix'],
    tools: ['propose_meta_description', 'suggest_change'], minBridge: '1.5.0',
    issueCodes: ['meta_description_missing', 'meta_description_too_short', 'meta_description_too_long'],
    manual: 'Edit the page in WordPress and write its meta description in your SEO plugin\'s box (140-155 characters).',
  },
  {
    key: 'canonical', label: 'Canonical URLs', scope: 'page', focus: 'canonical', platforms: ['wordpress'],
    tools: ['propose_canonical'], minBridge: '1.5.0',
    issueCodes: ['canonical_tag_errors'],
    manual: 'In your SEO plugin\'s box on the page, set the canonical URL to the page\'s own address (or leave it empty).',
  },
  {
    key: 'faq_schema', label: 'FAQ schema', scope: 'page', focus: 'faq', platforms: ['wordpress'],
    tools: ['propose_faq_schema'], minBridge: BRIDGE_CAPABILITY_MIN_VERSIONS.faq_schema,
    issueCodes: ['faq_schema'],
    manual: 'Add FAQPage structured data that repeats only the questions and answers the page shows (most SEO plugins have an FAQ block).',
  },
  {
    key: 'image_alt', label: 'Image alt text', scope: 'page', focus: 'alt', platforms: ['wordpress'],
    tools: ['propose_image_alt', 'suggest_change'], minBridge: BRIDGE_CAPABILITY_MIN_VERSIONS.media_alt,
    issueCodes: ['images_missing_alt_text'],
    manual: 'In WordPress → Media, open each image and fill in "Alternative text" with a short description of what it shows.',
  },
  {
    key: 'author_schema', label: 'Page schema types (WebPage, Contact, About, Service schema), Author & Article schema and heading levels', scope: 'page', focus: 'author_fix', platforms: ['wordpress'],
    tools: ['author_fix_preview', 'author_fix_status'], minBridge: BRIDGE_CAPABILITY_MIN_VERSIONS.author_schema_fix,
    issueCodes: [...AUTHOR_FIX_ISSUE_CODES],
    manual: 'Open the issue in Odito for the exact steps for your editor and SEO plugin.',
    // Its tools come only with the server's On-Page handoff (AgentRun.authorFix), never from the owner's text.
    ask: 'the owner clicks "Fix with AI" on that issue in the On-Page list',
  },
  {
    key: 'organization_schema', label: 'Organization schema through Rank Math (Person or Company, organization name, logo, business type, business address; asks the owner for the details it needs)', scope: 'site', focus: 'organization', platforms: ['wordpress'],
    tools: ['organization_fix_preview', 'propose_organization_schema'], minBridge: '1.5.0',
    issueCodes: ['organization_schema'],
    // Not fixable by Odito when the Organization entity is printed by the theme / a code snippet / Yoast: the audit row says
    // who prints it (context.organization.source) and the On-Page list then shows these steps instead of the Fix button.
    notFixableSources: ['other', 'microdata', 'yoast', 'aioseo'],
    needsInputWhenMissing: ['address'],
    manual: organizationManualSteps({ provider: 'rank_math', missing: ['address'], module: true }).join(' '),
  },
  {
    key: 'breadcrumb_schema', label: 'BreadcrumbList schema', scope: 'site', focus: 'breadcrumb', platforms: ['wordpress'],
    tools: ['breadcrumb_fix_preview', 'propose_breadcrumb_schema'], minBridge: BRIDGE_CAPABILITY_MIN_VERSIONS.breadcrumb_output,
    issueCodes: ['breadcrumblist_schema'],
    manual: 'Turn on breadcrumbs in your SEO plugin (Rank Math → Titles & Meta → Misc → Breadcrumbs, or Yoast → Settings → Advanced → Breadcrumbs), or add BreadcrumbList JSON-LD (Home › parent › page) to each page\'s head. Only one BreadcrumbList per page.',
  },
].map((c) => Object.freeze({ ...c, platforms: Object.freeze([...c.platforms]), tools: Object.freeze([...c.tools]), issueCodes: Object.freeze([...c.issueCodes]) })));

const BY_ISSUE = new Map(AGENT_CAPABILITIES.flatMap((c) => c.issueCodes.map((code) => [code, c])));

/** The capability that fixes this audit issue code, or null (the agent cannot fix it). */
export const capabilityForIssue = (code) => BY_ISSUE.get(String(code || '')) || null;

/** The capabilities whose tools are all offered in this run (all of them when `tools` is null: every tool offered). */
export function capabilitiesInRun(tools = null) {
  if (tools == null) return AGENT_CAPABILITIES;
  const offered = new Set(tools);
  return AGENT_CAPABILITIES.filter((c) => c.tools.some((t) => offered.has(t)));
}

const askOf = (c) => c.ask || `the owner asks for it by name ("Fix my ${c.label.toLowerCase()}")`;
/** How to get each fix that is NOT in this request: the owner asks by name, or uses the On-Page button. */
function askLines(now) {
  const rest = AGENT_CAPABILITIES.filter((c) => !now.includes(c));
  return rest.length ? ` To get another fix on the list: ${rest.map((c) => `${c.label}: ${askOf(c)}`).join('; ')}.` : '';
}

const words = (list) => list.map((c) => `${c.label}${c.scope === 'site' ? ' (one change for the whole site)' : ''}`).join('; ');

/**
 * The agent's per-run text: what Odito can fix at all (from this registry), which of those this request's tools do, and how
 * to answer anything else. Sent with the task, not in the cached system prompt, so it is always the real list.
 */
export function capabilityText(tools = null) {
  const now = capabilitiesInRun(tools);
  const lines = [
    `WHAT ODITO CAN FIX (the complete list; never claim any other fix, never leave one of these out): ${words(AGENT_CAPABILITIES)}.`,
  ];
  if (tools != null) {
    lines.push(now.length
      ? `Tools for these are in this request: ${words(now)}.${askLines(now)}`
      : `No fix tools are in this request (a question or a chat).${askLines(now)}`);
  }
  lines.push('Anything not on the list: say once that Odito cannot change it, give the short manual steps, and offer something useful instead. Never ask "shall I do the next page?" for a fix you cannot make.');
  return lines.join('\n');
}

/** "meta titles, meta descriptions, …" for the server-written fix task. */
export function capabilityWords() {
  return AGENT_CAPABILITIES.map((c) => c.label.toLowerCase()).join(', ');
}

/** The registry as the frontend reads it (GET /api/agent/capabilities). */
export function capabilitiesForClient() {
  return AGENT_CAPABILITIES.map(({ key, label, scope, platforms, issueCodes, minBridge, manual, notFixableSources, needsInputWhenMissing }) => ({
    key, label, scope, platforms, issueCodes, minBridge, manual,
    // Site conditions on top of the registry: an audit row whose entity is printed by one of these is not fixable by Odito;
    // one that misses one of these fields needs the owner's details (the button says so).
    notFixableSources: notFixableSources || [], needsInputWhenMissing: needsInputWhenMissing || [],
  }));
}

export default { AGENT_CAPABILITIES, capabilityForIssue, capabilitiesInRun, capabilityText, capabilityWords, capabilitiesForClient };
