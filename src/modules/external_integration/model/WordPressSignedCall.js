import mongoose from 'mongoose';

/**
 * One signed request from Odito to a paired WordPress site: what was called, how it ended and how long it took.
 * Never the key, the signature, the query, the body or anything the site answered. Deleted after 30 days.
 * scripts/reportWordPressPush.js reads it to show how many sites block Odito.
 */
export const SIGNED_CALL_TTL_SECONDS = 30 * 24 * 60 * 60;

const signedCallSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  installationId: { type: mongoose.Schema.Types.ObjectId, required: true },
  method: { type: String, required: true },
  route: { type: String, required: true },       // without the query
  keyId: { type: String, default: null },
  ok: { type: Boolean, required: true },
  reason: { type: String, required: true },      // PUSH_REASONS (signing/pushOutcome.js)
  reachedPlugin: { type: Boolean, default: null }, // null = unknown
  httpStatus: { type: Number, default: null },
  code: { type: String, default: null },         // the site's own error code, e.g. "odito_conflict"
  skewSeconds: { type: Number, default: null },
  durationMs: { type: Number, default: null },
  at: { type: Date, default: Date.now },
}, { collection: 'wordpress_signed_calls', versionKey: false });

signedCallSchema.index({ projectId: 1, at: -1 });
signedCallSchema.index({ at: 1 }, { expireAfterSeconds: SIGNED_CALL_TTL_SECONDS, name: 'signed_calls_ttl' });

const WordPressSignedCall = mongoose.models.WordPressSignedCall || mongoose.model('WordPressSignedCall', signedCallSchema);
export default WordPressSignedCall;
