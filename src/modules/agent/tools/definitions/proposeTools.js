/**
 * The v1 PROPOSE tools. Each one only calls Phase 2's changeService.propose(): it reads the live value, validates the
 * new one with the Phase 2 writer (bounds, Bridge rules, "WordPress would store it as is"), and stores an AgentChange in
 * "proposed". Nothing here writes to a site; a person approves and executes through the Phase 2 routes.
 *
 * Order for every call (runTool does 1-4, the handler 5-6):
 *   1. input schema + forbidden fields            2. policy / connection (the Bridge)
 *   3. pageUrl on the project's site and resolved to a WordPress post/page (registry 'post' URL check)
 *   4. per-project proposal cap                   5. tool-specific target checks (image -> attachment)
 *   6. changeService.propose()
 * `before` and `after` are returned wrapped as untrusted text (before is the site's value; after is the model's own
 * text, wrapped too so a value is never mistaken for an instruction when it is read back).
 */
import { refusal, ToolRefusal } from '../refusal.js';
import { defaultReadDeps, safeUrl, urlVariants } from './readTools.js';
import { assertOnSite } from '../validation.js';

const S = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const PAGE_URL = S(2048, { description: 'Absolute URL of the page on this project\'s website.' });
const REASON = S(500, { minLength: 10, description: 'Why this change helps, for the person who approves it (10-500 characters).' });

// Codes that mean "the page/image is not something that can be changed here", from the writers and the change service.
const NOT_FOUND_CODES = new Set(['PAGE_NOT_RESOLVED', 'UNSUPPORTED_POST_TYPE', 'INVALID_TARGET', 'NOT_FOUND']);


/** changeService.propose() with the agent as proposer; its errors become tool refusals with model-safe messages. */
async function proposeChange(svc, ctx, { tool, target, after, reason, review = null }) {
  const runId = ctx.runId ?? null; // the registry refused any runId that is not an ObjectId (INVALID_CONTEXT)
  try {
    return await svc.propose({ projectId: ctx.projectId, tool, target, after, reason, review, runId, proposedBy: { kind: 'agent', model: null, runId } });
  } catch (error) {
    if (error instanceof ToolRefusal) throw error;
    if (error?.name === 'ChangeError') {
      if (NOT_FOUND_CODES.has(error.code)) throw refusal('TARGET_NOT_FOUND', undefined, { field: 'pageUrl' });
      if (error.statusCode >= 500) throw refusal('UPSTREAM_ERROR', undefined, { retryable: true });
      throw error; // VALUE_OUT_OF_BOUNDS, NO_CHANGE, BRIDGE_REQUIRED, FAQ_NOT_ON_PAGE, ...: the registry returns code + message
    }
    throw error; // anything else -> UPSTREAM_ERROR in the registry
  }
}

const result = (change, created, extra = {}) => ({
  changeId: String(change._id),
  status: change.status,
  created,
  field: change.target?.field ?? null,
  pageUrl: extra.pageUrl ?? change.target?.url ?? null,
  before: change.before ?? null,
  after: change.after ?? null,
  expiresAt: change.expiresAt ? new Date(change.expiresAt).toISOString() : null,
  ...extra,
});

const COMMON_OUTPUT = ['changeId', 'status', 'created', 'field', 'pageUrl', 'before', 'after', 'expiresAt'];

// ── default dependencies ────────────────────────────────────────────────────────────────────────────────────────────
export const defaultProposeDeps = Object.freeze({
  async changeService() {
    return (await import('../../service/changeService.js')).getChangeService();
  },
  findCrawledPage: defaultReadDeps.findCrawledPage,
  /** The media-library attachment a rendered image is, via the existing identity resolver (reads only). */
  async resolveAttachment(ctx, snapshot) {
    const [{ default: wordPressService }, { default: WordPressCoreAdapter }, { resolveImageIdentity }] = await Promise.all([
      import('../../../external_integration/service/wordPressService.js'),
      import('../../../external_integration/adapters/wordpressCoreAdapter.js'),
      import('../../../external_integration/mediaFix/imageIdentityResolver.js'),
    ]);
    const connection = await wordPressService.getHydratedConnectionOrThrow(ctx.projectId);
    return resolveImageIdentity({ adapter: new WordPressCoreAdapter(connection), snapshot, siteUrl: connection.site_url });
  },
});

// ── tools ───────────────────────────────────────────────────────────────────────────────────────────────────────────
export function createProposeTools(overrides = {}) {
  const d = { ...defaultProposeDeps, ...overrides };

  const seoField = ({ name, tool, maxLength, describe }) => ({
    name,
    description: describe,
    kind: 'propose',
    risk: 'medium',
    requires: ['bridge'],
    inputSchema: obj({ pageUrl: PAGE_URL, value: S(maxLength, { minLength: 1 }), reason: REASON }, ['pageUrl', 'value', 'reason']),
    urlFields: { pageUrl: 'post' },
    outputFields: COMMON_OUTPUT,
    siteTextFields: ['before', 'after'],
    maxResultChars: 6_000,
    async handler(ctx, input, call) {
      const svc = await d.changeService();
      const { change, created } = await proposeChange(svc, ctx, { tool, target: { url: call.urls.pageUrl }, after: input.value, reason: input.reason });
      return result(change, created, { pageUrl: call.urls.pageUrl });
    },
  });

  const proposeMetaTitle = seoField({
    name: 'propose_meta_title', tool: 'meta_title', maxLength: 300,
    describe: 'Proposes a new SEO meta title for one WordPress page or post (10-70 characters, plain text). It does NOT change the site: it stores a proposal that a person must approve before anything is written. Read the current value with read_page_seo first. Returns the proposal id with the current (before) and proposed (after) values.',
  });
  const proposeMetaDescription = seoField({
    name: 'propose_meta_description', tool: 'meta_description', maxLength: 1000,
    describe: 'Proposes a new SEO meta description for one WordPress page or post (50-320 characters, plain text). It does NOT change the site: it stores a proposal that a person must approve before anything is written. Read the current value with read_page_seo first.',
  });
  const proposeCanonical = seoField({
    name: 'propose_canonical', tool: 'canonical', maxLength: 2048,
    describe: 'Proposes a canonical URL for one WordPress page or post. The canonical must be a plain absolute URL on this project\'s own site. It does NOT change the site: a person must approve the proposal first. Only propose one when duplicate or near-duplicate pages make it necessary.',
  });

  const proposeFaqSchema = {
    name: 'propose_faq_schema',
    description: 'Proposes FAQPage structured data (schema.org JSON-LD) for one WordPress page or post, from 1-10 question/answer pairs. Every pair must be a question and answer the page itself visibly shows (Odito checks this against its last crawl); never invent new ones. Plain text only. It does NOT change the site: a person must approve the proposal first. On medical/health sites the answers are flagged for human review.',
    kind: 'propose',
    risk: 'medium',
    requires: ['bridge'],
    inputSchema: obj({
      pageUrl: PAGE_URL,
      pairs: {
        type: 'array', minItems: 1, maxItems: 10,
        items: obj({ question: S(500, { minLength: 1 }), answer: S(2000, { minLength: 1 }) }, ['question', 'answer']),
      },
      reason: REASON,
    }, ['pageUrl', 'pairs', 'reason']),
    urlFields: { pageUrl: 'post' },
    outputFields: [...COMMON_OUTPUT, 'humanReviewRequired', 'reviewNote'],
    siteTextFields: ['before[].question', 'before[].answer', 'after[].question', 'after[].answer'],
    maxResultChars: 30_000,
    async handler(ctx, input, call) {
      const medical = ctx.project?.industry === 'healthcare';
      const review = medical
        ? { humanRequired: true, note: 'Medical content: a qualified person must check every answer before approving.' }
        : null;
      const svc = await d.changeService();
      const pairs = input.pairs.map((p) => ({ question: p.question, answer: p.answer }));
      const { change, created } = await proposeChange(svc, ctx, { tool: 'faq_schema', target: { url: call.urls.pageUrl }, after: pairs, reason: input.reason, review });
      return result(change, created, {
        pageUrl: call.urls.pageUrl,
        humanReviewRequired: change.review?.humanRequired === true,
        reviewNote: change.review?.note ?? null,
      });
    },
  };

  const proposeImageAlt = {
    name: 'propose_image_alt',
    description: 'Proposes new alt text for one image in the WordPress media library. Give the page the image appears on, plus EITHER its attachmentId OR its imageUrl (both from read_page_seo). The image must be one Odito\'s last crawl saw on that page and must map to exactly one media-library attachment. It does NOT change the site: a person must approve the proposal first. Alt text describes the image in plain words; do not stuff keywords.',
    kind: 'propose',
    risk: 'low',
    requires: ['bridge'],
    inputSchema: obj({
      pageUrl: PAGE_URL,
      attachmentId: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
      imageUrl: S(2048, { description: 'The image URL exactly as read_page_seo returned it.' }),
      value: S(1000, { minLength: 1 }),
      reason: REASON,
    }, ['pageUrl', 'value', 'reason']),
    urlFields: { pageUrl: 'post', imageUrl: 'image' },
    outputFields: [...COMMON_OUTPUT, 'attachmentId', 'imageUrl'],
    siteTextFields: ['before', 'after'],
    maxResultChars: 6_000,
    async handler(ctx, input, call) {
      const hasId = input.attachmentId !== undefined;
      const hasUrl = input.imageUrl !== undefined;
      if (hasId === hasUrl) throw refusal('INVALID_INPUT', 'Give exactly one of attachmentId or imageUrl.', { field: hasId ? 'attachmentId' : 'imageUrl' });

      // The image must be on THIS page according to the crawl: that is the evidence the target is the right image.
      const pageUrl = call.urls.pageUrl;
      const crawled = await d.findCrawledPage({ projectId: ctx.projectId, pageUrls: urlVariants(pageUrl) });
      const images = Array.isArray(crawled?.images) ? crawled.images : [];
      const urlsOf = (img) => [img?.src, img?.lazy_src, ...(Array.isArray(img?.srcset_urls) ? img.srcset_urls : [])].map(safeUrl).filter(Boolean);
      const wanted = hasUrl ? call.urls.imageUrl : null;
      const image = hasId
        ? images.find((img) => img?.wp_attachment_id != null && Number(img.wp_attachment_id) === input.attachmentId)
        : images.find((img) => urlsOf(img).includes(wanted));
      if (!image) {
        throw refusal('TARGET_NOT_FOUND', 'That image is not among the images Odito\'s last crawl saw on this page. Use read_page_seo to list them.', { field: hasId ? 'attachmentId' : 'imageUrl' });
      }
      const src = safeUrl(image.src) || urlsOf(image)[0] || null;
      // v1 supports only images served from the project's own site; a CDN-hosted one (found by attachmentId) is refused
      // with the same specific code as an imageUrl on another domain.
      assertOnSite(src, ctx, hasId ? 'attachmentId' : 'imageUrl', { otherDomainCode: 'IMAGE_NOT_ON_SITE' });
      const snapshot ={ src, lazySrc: safeUrl(image.lazy_src), srcsetUrls: urlsOf(image), wpAttachmentId: image.wp_attachment_id ?? null };

      let identity;
      try {
        identity = await d.resolveAttachment(ctx, snapshot);
      } catch (error) {
        if (error instanceof ToolRefusal) throw error;
        throw refusal('UPSTREAM_ERROR', undefined, { retryable: true });
      }
      if (identity?.status !== 'resolved' || !Number.isInteger(Number(identity.attachmentId))) {
        throw refusal('TARGET_NOT_FOUND', String(identity?.message || 'This image could not be matched to exactly one media-library attachment.').slice(0, 300), { field: hasId ? 'attachmentId' : 'imageUrl' });
      }
      const attachmentId = Number(identity.attachmentId);
      if (hasId && attachmentId !== input.attachmentId) throw refusal('TARGET_NOT_FOUND', 'That attachment id does not match the image file on this page.', { field: 'attachmentId' });

      const svc = await d.changeService();
      const { change, created } = await proposeChange(svc, ctx, { tool: 'image_alt', target: { attachmentId, url: src }, after: input.value, reason: input.reason });
      return result(change, created, { pageUrl, attachmentId, imageUrl: src });
    },
  };

  return Object.freeze([proposeMetaTitle, proposeMetaDescription, proposeCanonical, proposeFaqSchema, proposeImageAlt]);
}

export default createProposeTools;
