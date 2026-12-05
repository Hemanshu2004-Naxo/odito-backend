/**
 * Writers for the SEO title + meta description of a Wix page, changed in ONE Wix "Set Item SEO Tags" call
 * (publish: true). Two tools share this code:
 *   'wix_homepage_seo'  the matched published homepage (STATIC_PAGE; the Settings editor uses it)
 *   'wix_page_seo'      any other page Odito can match to a Wix item: a static page, a blog post (BLOG_POST) or a
 *                       store product (STORES_PRODUCT). target.id is Wix's own "{itemType}:{itemId}" reference.
 * Both plug into the same change service as the WordPress writers (propose -> approve -> execute -> verify -> undo on
 * AgentChange), see ../writerContract.js.
 *
 * The value read and written is the item's whole saved SEO state: { title, description, hasOverride, tags[, changed] }
 * where title/description are what the item renders (its own override, else inherited) and `tags` is its own override
 * list exactly as Wix stores it. Wix REPLACES `tags` in full, so the value to write is built from the value read
 * (buildAfter): every other override kept, only the field(s) being changed replaced. A field not being changed is not
 * touched at all, so an inherited title (for example a product title pattern) stays inherited. Undo writes `before`
 * back: the previous override list, or "reset to default" when the item had no overrides.
 *
 * Safety beyond the change service's own checks (approval, live re-read, atomic status):
 *   - preflight(): for a STATIC_PAGE, Wix's API reads only the DRAFT. Before any write the public page is fetched and
 *     every tag the write would re-publish is compared with what is live; anything that does not match stops the
 *     write (DRAFT_LIVE_CONFLICT). Blog posts and store products keep no separate draft in Wix (a save is live), so
 *     there is nothing to reconcile for them.
 *   - write(): re-reads the saved tags right before sending and refuses if they changed (Wix has no compare-and-set).
 *   - verifyLive(): the public page must show the new value(s) for the change to count as "live and verified";
 *     otherwise it reports pending (still the old values) or mismatch.
 * The Wix API key travels only inside site.credentials; it is never part of a value, an error or a log line.
 */
import { WriterError } from '../writerContract.js';
import { wixApi as defaultWixApi } from '../../../external_integration/wix/wixApi.js';
import {
  titleAndDescription, mergeTitleDescription, parseHead, reconcileDraftAndLive, explainConflicts, tagKey, tagValue,
  normText, WixTagError, parseItemRef, itemRef, hasSeparateDraft, ITEM_TYPE_LABEL,
  canonicalAndRobots, robotsFlags, mergeRobotsContent, mergeCanonicalRobots, effectiveRobots, sameUrl,
} from '../../../external_integration/wix/wixSeoTags.js';
import { fetchRenderedHtml } from '../../../external_integration/content/renderedHtml.js';

export const WIX_TITLE_MAX = 120;
export const WIX_DESCRIPTION_MAX = 320;
export const WIX_CANONICAL_MAX = 2048;
/** The fields a change can set. Older changes carry no `changed` list: they set the title and the description. */
export const WIX_FIELDS = Object.freeze(['title', 'description']);
export const WIX_ALL_FIELDS = Object.freeze(['title', 'description', 'canonical', 'noindex', 'nofollow']);
/** Canonical / noindex / nofollow are homepage-only (the Settings editor). */
const INDEXING_FIELDS = Object.freeze(['canonical', 'noindex', 'nofollow']);

/** An absolute http(s) URL with no credentials, no fragment and no whitespace. */
function assertCanonicalUrl(url) {
  if (typeof url !== 'string' || !url || url !== url.trim() || /\s/.test(url) || Array.from(url).length > WIX_CANONICAL_MAX) {
    throw new WriterError('refused', 'INVALID_CANONICAL', `The canonical URL must be one absolute address of at most ${WIX_CANONICAL_MAX} characters, without spaces.`);
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw new WriterError('refused', 'INVALID_CANONICAL', 'The canonical URL must be an absolute address starting with https:// or http://.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !/^https?:\/\//i.test(url)) throw new WriterError('refused', 'INVALID_CANONICAL', 'The canonical URL must start with https:// or http://.');
  if (parsed.username || parsed.password) throw new WriterError('refused', 'INVALID_CANONICAL', 'The canonical URL must not contain a user name or password.');
  if (parsed.hash) throw new WriterError('refused', 'INVALID_CANONICAL', 'The canonical URL must not contain a #fragment.');
  if (!parsed.hostname.includes('.')) throw new WriterError('refused', 'INVALID_CANONICAL', 'The canonical URL must have a full domain name.');
}

function assertText(value, label, max) {
  if (typeof value !== 'string') throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `${label} must be text.`);
  const length = Array.from(value).length;
  if (length < 1 || length > max) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `${label} must be 1-${max} characters (it is ${length}).`, { max, length });
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value) || normText(value) !== value) {
    throw new WriterError('refused', 'VALUE_NOT_STORABLE_AS_IS', `${label} must be one line of plain text without leading, trailing or repeated spaces.`);
  }
}

/** WixApiError / WixTagError / WixServiceError / anything -> WriterError of the right kind. */
function toWriterError(error) {
  if (error instanceof WriterError) return error;
  if (error instanceof WixTagError) return new WriterError('refused', error.code, error.message, error.details);
  if (error?.name === 'WixApiError') {
    const kind = ['refused', 'partial', 'uncertain'].includes(error.kind) ? error.kind : 'uncertain';
    return new WriterError(kind, error.code, error.message, { wixCode: error.wixCode ?? null });
  }
  if (error?.name === 'WixServiceError') return new WriterError('refused', error.code, error.message, error.details || null);
  return new WriterError('uncertain', error?.code || 'WRITE_OUTCOME_UNKNOWN', 'The request outcome is unknown.');
}
async function wix(fn) {
  try { return await fn(); } catch (error) { throw toWriterError(error); }
}

/** The comparable form of an override list: identity, rendered value and flags only (Wix may add empty fields). */
function comparableTags(tags) {
  return (Array.isArray(tags) ? tags : []).map((t) => ({
    key: tagKey(t) ?? `raw:${JSON.stringify(t)}`,
    value: tagValue(t),
    disabled: t?.disabled === true,
    custom: t?.custom === true,
  }));
}
const comparable = (v) => (v == null ? null : JSON.stringify({
  title: v.title ?? null, description: v.description ?? null, hasOverride: v.hasOverride === true, tags: comparableTags(v.tags),
}));

/** The fields a value changes (older homepage changes carried no list: both). */
const changedFields = (value) => (Array.isArray(value?.changed) && value.changed.length ? value.changed.filter((f) => WIX_ALL_FIELDS.includes(f)) : WIX_FIELDS);

const given = (v) => v !== undefined && v !== null;
const FIELD_LABEL = { title: 'title', description: 'meta description', canonical: 'canonical URL', noindex: 'noindex setting', nofollow: 'nofollow setting' };

/**
 * What the public page shows for one field. canonical: the first canonical link; noindex/nofollow: the effective
 * directive, from every robots meta tag AND the X-Robots-Tag header (whichever says "no" wins, like search engines).
 */
function observe(html, headers) {
  const head = parseHead(html);
  const robots = effectiveRobots(head, headers || {});
  return {
    title: head.title,
    description: head.description,
    canonical: head.canonical,
    canonicalCount: head.count('link:canonical'),
    robots: robots.meta.join(' | ') || null,
    xRobotsTag: robots.header,
    noindex: robots.noindex,
    nofollow: robots.nofollow,
    metaNoindex: robots.metaNoindex,
    metaNofollow: robots.metaNofollow,
    headerNoindex: robots.headerNoindex,
    headerNofollow: robots.headerNofollow,
  };
}

/** Does the observed field equal the expected value? (canonical: same URL; flags: booleans; text: normalised) */
function fieldMatches(field, observed, expected) {
  if (field === 'canonical') return expected == null ? false : sameUrl(observed?.canonical, expected) && (observed?.canonicalCount ?? 1) === 1;
  if (field === 'noindex' || field === 'nofollow') return typeof expected === 'boolean' && observed?.[field] === expected;
  return normText(observed?.[field]) === normText(expected);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{ tool?: 'wix_homepage_seo'|'wix_page_seo', api?: object, fetchHtml?: Function, verifyAttempts?: number, verifyDelayMs?: number, sleepFn?: Function }} [deps]
 */
export function createWixHomepageSeoWriter({
  tool = 'wix_homepage_seo',
  api = defaultWixApi,
  fetchHtml = (url) => fetchRenderedHtml(url, { siteUrl: url, cacheBust: true }),
  verifyAttempts = 3,
  verifyDelayMs = 4000,
  sleepFn = sleep,
} = {}) {
  const homepageTool = tool === 'wix_homepage_seo';
  const creds = (site) => site?.credentials;
  const ref = (target) => parseItemRef(target.id);
  const what = (target) => (homepageTool ? 'homepage' : ITEM_TYPE_LABEL[ref(target).itemType] || 'page');

  async function readSaved(site, target) {
    const { itemType, itemId } = ref(target);
    const item = await wix(() => api.getItemSeoTags(creds(site), itemId, itemType));
    const own = titleAndDescription(item.tags);
    const inherited = titleAndDescription(item.resolvedTags || []);
    const indexing = canonicalAndRobots(item.tags, item.resolvedTags || []);
    const flags = robotsFlags(indexing.robots);
    return {
      item,
      value: {
        title: own.title ?? inherited.title ?? null,
        description: own.description ?? inherited.description ?? null,
        // Derived for display, preview and verification. Equality (comparable) uses the override list, which holds them.
        canonical: indexing.canonical,
        canonicalSource: indexing.canonicalSource,
        robots: indexing.robots,
        robotsSource: indexing.robotsSource,
        noindex: flags.noindex,
        nofollow: flags.nofollow,
        hasOverride: item.hasOverride === true || item.tags.length > 0,
        tags: item.tags,
      },
    };
  }

  async function readPublic(target) {
    try {
      const { html, headers } = await fetchHtml(target.url);
      const head = parseHead(html);
      head.robots = effectiveRobots(head, headers || {});
      return head;
    } catch (error) {
      throw new WriterError('refused', 'PUBLIC_PAGE_UNREADABLE', `Odito could not read the public ${what(target)} (${error?.code || 'error'}), so it cannot check what is live.`);
    }
  }

  return Object.freeze({
    tool,
    platform: 'wix',

    async resolveTarget(site, raw) {
      const home = site?.connection?.homepage;
      if (site?.connection?.status !== 'connected' || !home?.item_id || !home?.url) {
        throw new WriterError('refused', 'WIX_NOT_TESTED', 'Run Test Connection for Wix first, so Odito knows which pages are on your Wix site.');
      }
      if (homepageTool) {
        if (raw?.url && normText(raw.url).replace(/\/+$/, '') !== normText(home.url).replace(/\/+$/, '')) {
          throw new WriterError('refused', 'INVALID_TARGET', 'Only the matched Wix homepage can be changed.');
        }
        return { type: 'page', id: String(home.item_id), url: home.url, field: 'seo_tags' };
      }
      if (!raw?.url || typeof site.findPage !== 'function') throw new WriterError('refused', 'INVALID_TARGET', 'A page URL on the Wix site is required.');
      const page = await wix(() => site.findPage(raw.url));
      if (page.homepage) throw new WriterError('refused', 'INVALID_TARGET', 'The homepage is changed with its own tool (wix_homepage_seo).');
      return { type: 'page', id: itemRef(page.itemType, page.itemId), url: page.url, field: 'seo_tags' };
    },

    /** The input: a title, a description, or both. A field that is not given is left exactly as it is. */
    validate(after) {
      const required = homepageTool ? 'A title, a meta description, a canonical URL or a robots setting is required.' : 'A title or a meta description is required.';
      if (!after || typeof after !== 'object') throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', required);
      const fields = WIX_ALL_FIELDS.filter((f) => given(after[f]));
      if (!fields.length) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', required);
      if (!homepageTool && fields.some((f) => INDEXING_FIELDS.includes(f))) {
        throw new WriterError('refused', 'FIELD_NOT_SUPPORTED', 'Canonical URL, noindex and nofollow can be changed on the Wix homepage only.');
      }
      if (given(after.title)) assertText(after.title, 'SEO title', WIX_TITLE_MAX);
      if (given(after.description)) assertText(after.description, 'Meta description', WIX_DESCRIPTION_MAX);
      if (given(after.canonical)) {
        const mode = after.canonical?.mode;
        if (mode === 'custom') assertCanonicalUrl(after.canonical.url);
        else if (mode !== 'default') throw new WriterError('refused', 'INVALID_CANONICAL', 'The canonical change must set a URL or restore the Wix default.');
      }
      for (const f of ['noindex', 'nofollow']) {
        if (given(after[f]) && typeof after[f] !== 'boolean') throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `${f} must be on or off.`);
      }
    },

    /**
     * The full value to write: the item's current overrides with only the given field(s) replaced. A canonical or
     * robots field that would not change anything is dropped; the robots tag keeps every other directive.
     */
    buildAfter(before, input) {
      const indexingGiven = INDEXING_FIELDS.some((f) => given(input?.[f]));
      const differs = {
        title: given(input?.title) && normText(before?.title) !== normText(input.title),
        description: given(input?.description) && normText(before?.description) !== normText(input.description),
        canonical: given(input?.canonical) && (input.canonical.mode === 'default'
          ? before?.canonicalSource === 'page'
          : normText(before?.canonical) !== input.canonical.url),
        noindex: given(input?.noindex) && (before?.noindex === true) !== input.noindex,
        nofollow: given(input?.nofollow) && (before?.nofollow === true) !== input.nofollow,
      };
      // Title/description alone keep their older rule (both given = both written). With a canonical/robots field, only
      // what actually changes is written, so an unchanged inherited title stays inherited.
      const changed = indexingGiven
        ? WIX_ALL_FIELDS.filter((f) => differs[f])
        : WIX_FIELDS.filter((f) => given(input?.[f]));
      if (!changed.length || changed.every((f) => !differs[f])) {
        const asked = WIX_ALL_FIELDS.filter((f) => given(input?.[f]));
        if (asked.length === 2 && asked.includes('title') && asked.includes('description')) throw new WriterError('refused', 'NO_CHANGE', 'This page already has this title and description.');
        if (asked.length === 1) throw new WriterError('refused', 'NO_CHANGE', `This page already has this ${FIELD_LABEL[asked[0]]}.`);
        throw new WriterError('refused', 'NO_CHANGE', 'This page already has these settings.');
      }
      const robotsChange = {
        ...(changed.includes('noindex') ? { noindex: input.noindex } : {}),
        ...(changed.includes('nofollow') ? { nofollow: input.nofollow } : {}),
      };
      const robotsChanged = Object.keys(robotsChange).length > 0;
      const robots = robotsChanged ? mergeRobotsContent(before?.robots, robotsChange) : before?.robots ?? null;
      let tags;
      try {
        tags = mergeTitleDescription(before?.tags, {
          title: changed.includes('title') ? input.title : undefined,
          description: changed.includes('description') ? input.description : undefined,
        });
        tags = mergeCanonicalRobots(tags, {
          canonical: changed.includes('canonical') ? input.canonical : undefined,
          robots: robotsChanged ? robots : undefined,
        });
      } catch (error) { throw toWriterError(error); }
      const canonicalDefault = changed.includes('canonical') && input.canonical.mode === 'default';
      const flags = robotsFlags(robots);
      return {
        title: changed.includes('title') ? input.title : before?.title ?? null,
        description: changed.includes('description') ? input.description : before?.description ?? null,
        // Restoring the default: Wix decides the URL, so it is only known after the write (verifyLive reads it).
        canonical: changed.includes('canonical') ? (canonicalDefault ? null : input.canonical.url) : before?.canonical ?? null,
        canonicalSource: changed.includes('canonical') ? (canonicalDefault ? 'inherited' : 'page') : before?.canonicalSource ?? null,
        ...(changed.includes('canonical') ? { canonicalMode: input.canonical.mode } : {}),
        robots,
        robotsSource: robotsChanged ? 'page' : before?.robotsSource ?? null,
        noindex: flags.noindex,
        nofollow: flags.nofollow,
        hasOverride: tags.length > 0,
        tags,
        changed,
      };
    },

    requiresBridge: false,
    conditionalWrites: () => false,
    equals: (a, b) => comparable(a) === comparable(b),

    async readLive(site, target) {
      return (await readSaved(site, target)).value;
    },

    /**
     * STATIC_PAGE: stops (refused) unless draft and live can be reconciled for a write that changes only the title and
     * description. Other item types keep no separate draft in Wix, so there is nothing to reconcile.
     */
    async preflight(site, target) {
      if (!hasSeparateDraft(ref(target).itemType)) return { checked: 0, noDraft: true };
      const { item, value } = await readSaved(site, target);
      const live = await readPublic(target);
      const result = reconcileDraftAndLive(item, live);
      const conflicts = [...result.conflicts];
      if (normText(value.title) !== normText(live.title)) conflicts.unshift({ key: 'title', reason: 'draft_live_differ', draft: value.title, live: live.title });
      if (normText(value.description) !== normText(live.description)) conflicts.unshift({ key: 'meta:name:description', reason: 'draft_live_differ', draft: value.description, live: live.description });
      if (live.count('title') > 1 || live.count('meta:name:description') > 1) {
        conflicts.push({ key: 'title', reason: 'duplicate_live', draft: null, live: null });
      }
      if (conflicts.length) {
        throw new WriterError('refused', 'DRAFT_LIVE_CONFLICT', explainConflicts(conflicts.map((c) => (c.reason === 'duplicate_live' ? { ...c, reason: 'unreadable_override' } : c))), { conflicts });
      }
      if (result.limited) {
        throw new WriterError('refused', 'RECONCILE_INCOMPLETE', 'Wix did not return the tags this page inherits, so Odito cannot check for live-only tags. Nothing was changed.');
      }
      return { checked: result.checked };
    },

    async write(site, target, value, { expected } = {}) {
      const { value: current } = await readSaved(site, target);
      if (comparable(current) !== comparable(expected)) throw new WriterError('conflict', 'CONFLICT', 'The page\'s saved SEO tags changed in Wix just before the write.');
      const { itemType, itemId } = ref(target);
      if (!(value.tags || []).length) {
        // Restoring the default canonical removed the page's last own tag: reset rather than send an empty list.
        await wix(() => api.resetItemSeoTagsToDefault(creds(site), itemId, itemType));
      } else {
        await wix(() => api.setItemSeoTags(creds(site), itemId, value.tags, { publish: true, itemType }));
      }
      return { conditional: false };
    },

    async restore(site, target, value, { expected } = {}) {
      const { value: current } = await readSaved(site, target);
      if (comparable(current) !== comparable(expected)) throw new WriterError('conflict', 'CONFLICT', 'The page\'s saved SEO tags changed in Wix since Odito wrote them.');
      const { itemType, itemId } = ref(target);
      if (!value?.hasOverride || !(value.tags || []).length) {
        // The item inherited its tags before: remove its own tags again rather than sending an empty list.
        await wix(() => api.resetItemSeoTagsToDefault(creds(site), itemId, itemType));
      } else {
        await wix(() => api.setItemSeoTags(creds(site), itemId, value.tags, { publish: true, itemType }));
      }
      return { conditional: false };
    },

    /**
     * Does the PUBLIC page show the new value(s)? Only the field(s) this change set are checked (a field left alone
     * may render through a Wix pattern). A few tries with a short wait (Wix/CDN caches).
     * Each field is checked on its own (`fields`): live = the public page shows it; pending = it still shows the old
     * value; mismatch = it shows something else; header = the robots meta tag is right but an X-Robots-Tag header
     * still says otherwise (Wix SEO tags cannot change it). The change is "live" only when every field is.
     * @returns {{ ok: boolean, state: 'live'|'pending'|'mismatch'|'unreadable', observed: object|null, fields: object[], attempts: number, at: Date }}
     */
    async verifyLive(site, target, value, { previous = null, attempts = verifyAttempts, reference = null } = {}) {
      // Undo checks `before`, which carries no list: the fields the change itself set are the ones to compare.
      const fields = changedFields(Array.isArray(value?.changed) ? value : reference || value);
      // A restored default canonical is whatever Wix now resolves for the page: read it once.
      const expected = Object.fromEntries(fields.map((f) => [f, value?.[f]]));
      if (fields.includes('canonical') && expected.canonical == null) {
        try { expected.canonical = (await readSaved(site, target)).value.canonical ?? null; } catch { expected.canonical = null; }
      }
      const fieldState = (f, obs) => {
        if (fieldMatches(f, obs, expected[f])) return 'live';
        if ((f === 'noindex' || f === 'nofollow') && expected[f] === false) {
          const metaOk = f === 'noindex' ? obs.metaNoindex === false : obs.metaNofollow === false;
          const headerSays = f === 'noindex' ? obs.headerNoindex : obs.headerNofollow;
          if (metaOk && headerSays) return 'header';
        }
        if (f === 'canonical' && expected.canonical == null && previous?.canonical && obs.canonical && !sameUrl(obs.canonical, previous.canonical)) return 'live';
        if (previous && fieldMatches(f, obs, previous[f])) return 'pending';
        return previous ? 'mismatch' : 'unknown';
      };
      const report = (obs) => fields.map((f) => ({
        field: f,
        state: fieldState(f, obs),
        expected: expected[f] ?? null,
        observed: f === 'noindex' || f === 'nofollow' ? obs[f] : obs[f] ?? null,
      }));
      let observed = null;
      let states = [];
      let n = 0;
      for (n = 1; n <= attempts; n += 1) {
        try {
          const { html, headers } = await fetchHtml(target.url);
          observed = observe(html, headers);
          states = report(observed);
          if (states.every((s) => s.state === 'live')) return { ok: true, state: 'live', observed, fields: states, attempts: n, at: new Date() };
        } catch {
          observed = null;
          states = [];
        }
        if (n < attempts) await sleepFn(verifyDelayMs);
      }
      n = Math.min(n, attempts);
      if (!observed) return { ok: false, state: 'unreadable', observed: null, fields: [], attempts: n, at: new Date() };
      const has = (s) => states.some((x) => x.state === s);
      // Without the old value to compare with, a field that is not new counts as pending only if another one is live.
      const state = has('mismatch') || has('header') ? 'mismatch'
        : has('pending') || (has('unknown') && has('live')) ? 'pending'
          : 'mismatch';
      return { ok: false, state, observed, fields: states, attempts: n, at: new Date() };
    },
  });
}

export const createWixPageSeoWriter = (deps = {}) => createWixHomepageSeoWriter({ ...deps, tool: 'wix_page_seo' });

export default createWixHomepageSeoWriter;
