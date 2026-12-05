/**
 * suggest_change: one suggested value for one page field, which the owner reviews in the chat (AgentSuggestion):
 * Like it -> the change log for approval (plugin connected) or a Copy card (not connected); Don't like it -> up to two
 * regenerations, then pick one of the three (service/suggestionService.js). Owner decision 2026-12-04: titles, meta
 * descriptions and alt text are ALWAYS suggested first, plugin or not (SUGGEST_FIRST_FIELDS).
 *
 * Earlier: the agent's answer when it CANNOT propose (no WordPress / Odito SEO Bridge on the site).
 *
 * It changes nothing and stores nothing beyond the run's own step log: it validates one ready-to-paste value for one
 * page field and returns it as structured data. The chat turns that result into an "Apply to your website" card
 * (Copy text + Connect WordPress). When the Bridge IS available the tool refuses, because propose_* (approve in the
 * chat, Odito applies it) is the right path then. Owner decision 2026-12-02: "Connect + copy card".
 */
import { refusal } from '../refusal.js';
import { isVersionAtLeast } from '../../../external_integration/service/seoBridgeVersion.js';

export const SUGGEST_FIELDS = Object.freeze({
  meta_description: { label: 'Meta description', max: 170 },
  meta_title: { label: 'Meta title', max: 70 },
  image_alt: { label: 'Image alt text', max: 150 },
  canonical: { label: 'Canonical URL', max: 500 },
});
export const SUGGEST_BRIDGE_MIN_VERSION = '1.5.0';
/** Fields the owner reviews in the chat first even when the plugin could take a proposal directly. */
export const SUGGEST_FIRST_FIELDS = Object.freeze(['meta_title', 'meta_description', 'image_alt']);

export const defaultSuggestDeps = Object.freeze({
  /** Stores the suggestion the chat card reviews (lazy import: the service imports this file). */
  async createSuggestion(args) {
    const { getSuggestionService } = await import('../../service/suggestionService.js');
    return getSuggestionService().create(args);
  },
});

const S = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** True when the site can take proposals (connected WordPress with Bridge 1.5.0+): then suggest_change refuses. */
export const canPropose = (ctx) => {
  const wp = ctx?.connections?.wordpress || {};
  return !!(wp.connected && wp.bridgeInstalled && isVersionAtLeast(wp.bridgeVersion, SUGGEST_BRIDGE_MIN_VERSION, { unknownIs: false }));
};

/** Fields Odito can write on Wix (any page's SEO title + meta description, through the wix_* writers). */
export const WIX_FIELDS = Object.freeze(['meta_title', 'meta_description']);

/** Same page, ignoring a trailing slash, the hash and the host's case. */
export function samePage(a, b) {
  try {
    const x = new URL(a); const y = new URL(b);
    const path = (u) => (u.pathname.replace(/\/+$/, '') || '/');
    return x.protocol === y.protocol && x.host.toLowerCase() === y.host.toLowerCase() && path(x) === path(y) && x.search === y.search;
  } catch { return false; }
}

/** True when a URL is on the Wix site (same host, under the site's path: free Wix sites live under /<site-name>). */
export function onWixSite(pageUrl, siteUrl) {
  try {
    const p = new URL(pageUrl); const s = new URL(siteUrl);
    if (p.host.toLowerCase() !== s.host.toLowerCase()) return false;
    const base = s.pathname.replace(/\/+$/, '');
    return !base || p.pathname === base || p.pathname.startsWith(`${base}/`);
  } catch { return false; }
}

/**
 * True when a liked suggestion can go to the Wix approval flow: Wix tested, a title/description, a page on the Wix
 * site. Which Wix item it is (page, blog post, product) is found at click time; a page Wix does not know falls back
 * to copy and paste.
 */
export const wixCanTake = (ctx, field, pageUrl) => {
  const wix = ctx?.connections?.wix || {};
  return !!(wix.connected && WIX_FIELDS.includes(field) && onWixSite(pageUrl, wix.siteUrl || wix.homepageUrl));
};

/** How the owner applies a liked suggestion: 'wordpress' | 'wix' (Odito applies it after approval) or 'manual'. */
export const applyRoute = (ctx, field, pageUrl) => (canPropose(ctx) ? 'wordpress' : wixCanTake(ctx, field, pageUrl) ? 'wix' : 'manual');

export function createSuggestTools(overrides = {}) {
  const d = { ...defaultSuggestDeps, ...overrides };
  const suggestChange = {
    name: 'suggest_change',
    description: 'Suggests ONE value for one field of one page (meta title, meta description, image alt text; canonical only when no propose_canonical is offered). The owner reviews it in a card under your answer: they can like it (then it goes to the change log for approval when Odito can apply it on their site, or they copy it) or ask for another one. It changes nothing on the site. Call it once per item, after reading the page with read_crawled_page. For image_alt also give imageUrl.',
    kind: 'draft',
    risk: 'low',
    requires: [],
    inputSchema: {
      type: 'object',
      properties: {
        pageUrl: S(2048, { description: 'An absolute http(s) URL of a page on this project\'s website.' }),
        field: { type: 'string', enum: Object.keys(SUGGEST_FIELDS) },
        value: S(500, { minLength: 1, description: 'The exact new text to paste.' }),
        currentValue: S(500, { description: 'The current value as read_crawled_page showed it (empty if none).' }),
        imageUrl: S(2048, { description: 'image_alt only: the image\'s URL.' }),
        reason: S(300, { minLength: 10, description: 'One short sentence: what is wrong now and why the new value is better.' }),
      },
      required: ['pageUrl', 'field', 'value', 'reason'],
      additionalProperties: false,
    },
    urlFields: { pageUrl: 'site' },
    outputFields: ['suggestionId', 'pageUrl', 'field', 'fieldLabel', 'value', 'chars', 'currentValue', 'imageUrl', 'reason', 'apply', 'platform'],
    siteTextFields: ['currentValue'],
    maxResultChars: 2_000,
    async handler(ctx, input, call) {
      const proposable = canPropose(ctx);
      if (proposable && !SUGGEST_FIRST_FIELDS.includes(input.field)) throw refusal('NOT_AVAILABLE', 'WordPress and the Odito SEO Bridge are connected: use the propose_* tool so the owner can approve it in the chat.');
      const spec = SUGGEST_FIELDS[input.field];
      const value = clean(input.value);
      if (!value) throw refusal('INVALID_INPUT', 'value is empty.', { field: 'value' });
      if (value.length > spec.max) throw refusal('INVALID_INPUT', `${spec.label} is ${value.length} characters; keep it at most ${spec.max}.`, { field: 'value' });
      if (input.field === 'image_alt' && !input.imageUrl) throw refusal('INVALID_INPUT', 'image_alt needs imageUrl.', { field: 'imageUrl' });
      if (input.field === 'canonical' && !/^https?:\/\//i.test(value)) throw refusal('INVALID_INPUT', 'A canonical must be an absolute http(s) URL.', { field: 'value' });
      let imageUrl = null;
      if (input.imageUrl) { try { const u = new URL(input.imageUrl); if (['http:', 'https:'].includes(u.protocol)) imageUrl = u.href; } catch { /* dropped */ } }
      const currentValue = input.currentValue ? clean(input.currentValue).slice(0, 200) : null;
      const reason = clean(input.reason).slice(0, 200);
      let suggestionId = null;
      // A run's suggestion is stored so the owner can like it, ask for another, or pick one; outside a run (tests,
      // tools called by hand) nothing is stored and the card is copy-only.
      if (ctx.runId) {
        const saved = await d.createSuggestion({ projectId: ctx.projectId, runId: ctx.runId, field: input.field, pageUrl: call.urls.pageUrl, imageUrl, currentValue, value, reason });
        suggestionId = saved?._id ? String(saved._id) : null;
      }
      return {
        suggestionId,
        pageUrl: call.urls.pageUrl,
        field: input.field,
        fieldLabel: spec.label,
        value,
        chars: value.length,
        // Kept short so the whole result fits the run's step preview (1,000 characters), which the chat card reads.
        currentValue,
        imageUrl,
        reason,
        // How the owner applies it: like it -> change log (WordPress plugin, or Wix for the homepage title/description), or by hand.
        apply: applyRoute(ctx, input.field, call.urls.pageUrl) === 'manual' ? 'manual' : 'like_to_propose',
        platform: ctx?.site?.platform || 'unknown',
      };
    },
  };
  return Object.freeze([suggestChange]);
}

export default createSuggestTools;
