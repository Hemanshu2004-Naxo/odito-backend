import mongoose from 'mongoose';

/** Pages per reason at the end of a day (UTC): the Trend column. */
const schema = new mongoose.Schema({
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  site_url: { type: String, required: true },
  day: { type: String, required: true }, // YYYY-MM-DD
  /** key: the reason, or "other:<coverageState>". */
  counts: { type: [new mongoose.Schema({ key: String, count: Number }, { _id: false })], default: [] },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, collection: 'page_index_daily' });

schema.index({ project_id: 1, site_url: 1, day: 1 }, { unique: true });

export default mongoose.models.PageIndexDaily || mongoose.model('PageIndexDaily', schema);
