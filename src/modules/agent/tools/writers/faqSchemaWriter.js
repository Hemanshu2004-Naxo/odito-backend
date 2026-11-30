/**
 * Agent writer for FAQPage schema through the Odito SEO Bridge (/odito/v1/faq-schema/{postId}). The Bridge stores the
 * question/answer pairs in its own post meta and renders the JSON-LD itself; post content is never touched.
 *
 * Value (before / after): an array of { question, answer } plain-text pairs, or null when the page has no Bridge FAQ.
 * Checks:
 *   - 1..50 pairs, plain text, already in the exact form the Bridge stores (sanitizeFaqPairs leaves it unchanged)
 *   - the SAME visible-on-page rule as the Task flow (wordPressSeoFixService.assertFaqPairsAreVisibleOnPage): every pair
 *     must be a question/answer the crawler saw on that page (seo_page_data.faq_howto_signals.faq_pairs); schema is never
 *     published for content the page does not show (FAQ_NOT_ON_PAGE)
 * Bridge: 1.5.0 to change an existing FAQ; 1.7.0 whenever "no FAQ" is on either side, because undoing an added FAQ needs
 * DELETE /faq-schema (Bridge 1.7.0). Writes are not conditional (the Bridge has no compare-and-set for FAQ); the change
 * service re-reads the live value immediately before every write and undo.
 */
import mongoose from 'mongoose';
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';
import { BRIDGE_CAPABILITY_MIN_VERSIONS } from '../../../external_integration/service/seoBridgeVersion.js';
import { sanitizeFaqPairs, buildFaqPageJsonLd, faqPairsAreSubset, FAQ_LIMITS } from '../../../tasks/service/faqSchema.js';
import { WriterError, sameValue } from '../writerContract.js';
import { siteCall, resolvePageTarget, defaultResolvePage } from './common.js';

/** The FAQ pairs the crawler saw on the page (same source as the Task flow's visible-on-page check). */
export async function defaultPageFaqPairs(projectId, pageUrl) {
  const page = await mongoose.connection.db.collection('seo_page_data').findOne(
    { projectId: new mongoose.Types.ObjectId(String(projectId)), url: pageUrl },
    { projection: { 'faq_howto_signals.faq_pairs': 1 } },
  );
  return sanitizeFaqPairs(page?.faq_howto_signals?.faq_pairs);
}

const normalize = (pairs) => (Array.isArray(pairs) && pairs.length ? pairs.map((p) => ({ question: p.question, answer: p.answer })) : null);

export function createFaqSchemaWriter({ bridge = oditoSeoBridgeService, resolvePage = defaultResolvePage, pageFaqPairs = defaultPageFaqPairs } = {}) {
  async function put(site, target, value) {
    if (value == null) {
      await siteCall(() => bridge.deleteFaqSchema(site.connection, target.id));
    } else {
      await siteCall(() => bridge.writeFaqSchema(site.connection, target.id, buildFaqPageJsonLd(value)));
    }
    return { conditional: false };
  }

  return Object.freeze({
    tool: 'faq_schema',
    async resolveTarget(site, raw) {
      const page = await resolvePageTarget(resolvePage, site.connection, raw?.url);
      return { ...page, field: 'faq_schema' };
    },
    async validate(after, site, target) {
      if (!Array.isArray(after) || after.length < 1 || after.length > FAQ_LIMITS.maxPairs) {
        throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `An FAQ needs 1-${FAQ_LIMITS.maxPairs} question/answer pairs.`);
      }
      const clean = sanitizeFaqPairs(after);
      // eslint-disable-next-line no-control-regex
      const hasMarkup = after.some((p) => [p?.question, p?.answer].some((s) => typeof s !== 'string' || /[<>]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s)));
      if (hasMarkup || !sameValue(clean, normalize(after))) {
        throw new WriterError('refused', 'VALUE_NOT_STORABLE_AS_IS', 'Every pair must be plain text (no markup, no duplicates, no empty question or answer, within the length limits).');
      }
      const visible = await pageFaqPairs(site.projectId, target.url);
      if (!faqPairsAreSubset(clean, visible)) {
        throw new WriterError('refused', 'FAQ_NOT_ON_PAGE', 'FAQ schema can only describe questions and answers the page itself shows. Crawl the page again if it changed.');
      }
    },
    minBridgeVersion: ({ before, after } = {}) => (before == null || after == null ? BRIDGE_CAPABILITY_MIN_VERSIONS.faq_schema_delete : '1.5.0'),
    conditionalWrites: () => false,
    async readLive(site, target) {
      const stored = await siteCall(() => bridge.readFaqSchema(site.connection, target.id));
      return normalize(stored?.pairs);
    },
    equals: (a, b) => sameValue(normalize(a), normalize(b)),
    write: put,
    restore: put,
  });
}

export default createFaqSchemaWriter;
