import mongoose from 'mongoose';

/**
 * One URL of one Search Console property, and what Google last said about it. `reason` is always Google's answer: a failed API call is
 * kept apart in `last_error` and never changes it.
 */
export const URL_SOURCES = Object.freeze(['sitemap', 'crawler', 'search_analytics', 'wordpress', 'gsc_export']);

const schema = new mongoose.Schema({
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  site_url: { type: String, required: true },
  url: { type: String, required: true },
  url_hash: { type: String, required: true }, // sha256 of url: a long URL does not fit an index key well
  sources: { type: [{ type: String, enum: URL_SOURCES }], default: [] },
  /** The reason named in an uploaded Search Console export. Only shown until Google's own answer is in. */
  export_issue: { type: String, default: null },

  reason: { type: String, default: null }, // classify.js REASONS; null = not inspected yet
  verdict: { type: String, default: null },
  coverage_state: { type: String, default: null },
  robots_txt_state: { type: String, default: null },
  indexing_state: { type: String, default: null },
  page_fetch_state: { type: String, default: null },
  google_canonical: { type: String, default: null },
  user_canonical: { type: String, default: null },
  last_crawl_time: { type: Date, default: null },
  referring_urls: { type: [String], default: [] },
  sitemaps: { type: [String], default: [] },
  last_inspected_at: { type: Date, default: null },
  raw: { type: mongoose.Schema.Types.Mixed, default: null },

  /** Last time the worker tried this URL, whether or not Google answered. */
  last_attempt_at: { type: Date, default: null },
  last_error: { type: new mongoose.Schema({ code: String, message: String, at: Date }, { _id: false }), default: null },
  recheck_requested_at: { type: Date, default: null },
  /** The owner said they fixed this page (Google has to crawl it again before the reason can change). */
  fixed_at: { type: Date, default: null },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, collection: 'page_index_urls', minimize: false });

schema.index({ project_id: 1, site_url: 1, url_hash: 1 }, { unique: true });
schema.index({ project_id: 1, site_url: 1, reason: 1, last_crawl_time: -1 });
schema.index({ project_id: 1, site_url: 1, last_attempt_at: 1 });
schema.index({ project_id: 1, site_url: 1, recheck_requested_at: 1 }, { partialFilterExpression: { recheck_requested_at: { $type: 'date' } } });

export default mongoose.models.PageIndexUrl || mongoose.model('PageIndexUrl', schema);
