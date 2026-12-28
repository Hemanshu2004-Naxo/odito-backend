import mongoose from 'mongoose';

/**
 * Security event log (security hardening step 5): sign-ins, password and account changes, admin actions, refused plugin keys,
 * rate-limit blocks. Written only by src/services/security/securityEvents.js, which strips passwords, tokens, codes and keys first.
 * Records delete themselves after a year (TTL index on `at`).
 */
export const SECURITY_EVENT_TTL_S = 365 * 24 * 60 * 60;

const securityEventSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  event: { type: String, required: true },
  outcome: { type: String, enum: ['success', 'failure', 'info'], default: 'info' },
  status: { type: Number, default: null },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  email: { type: String, default: null },
  ip: { type: String, default: null },
  userAgent: { type: String, default: null },
  method: { type: String, default: null },
  path: { type: String, default: null },
  details: { type: mongoose.Schema.Types.Mixed, default: undefined },
}, { versionKey: false, collection: 'securityevents' });

securityEventSchema.index({ at: 1 }, { expireAfterSeconds: SECURITY_EVENT_TTL_S, name: 'idx_securityevents_ttl' });
securityEventSchema.index({ userId: 1, at: -1 }, { name: 'idx_securityevents_user_at' });
securityEventSchema.index({ event: 1, at: -1 }, { name: 'idx_securityevents_event_at' });

export default mongoose.models.SecurityEvent || mongoose.model('SecurityEvent', securityEventSchema);
