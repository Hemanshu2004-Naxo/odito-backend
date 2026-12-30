import mongoose from 'mongoose';

/** One Search Console property, shared by every project that uses it: the lock that keeps a site to one worker, and today's quota. */
const schema = new mongoose.Schema({
  site_url: { type: String, required: true, unique: true },
  lease_owner: { type: String, default: null },
  lease_until: { type: Date, default: null },
  quota_day: { type: String, default: null }, // Google's quota day: YYYY-MM-DD in Pacific time
  quota_used: { type: Number, default: 0 },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, collection: 'page_index_properties' });

export default mongoose.models.PageIndexProperty || mongoose.model('PageIndexProperty', schema);
