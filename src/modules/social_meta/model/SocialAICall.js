import mongoose from 'mongoose';

/**
 * One Claude call made by the social-media AI (strategy, calendar, design brief, concept quality, design director):
 * which model, what for, the tokens the provider reported and an ESTIMATED cost from the agent's price table
 * (agent/config.js MODEL_PRICES), so the cost report can cover all of Odito. One record per HTTP attempt (a retry is a
 * second record: it is billed too). Kept 180 days. No prompt or answer text is stored.
 */
export const SOCIAL_AI_CALL_RETENTION_DAYS = 180;

const socialAICallSchema = new mongoose.Schema({
  model: { type: String, default: null, maxlength: 100 },
  purpose: { type: String, default: null, maxlength: 80 },   // the tool name of the call, e.g. the strategy or calendar tool
  ok: { type: Boolean, default: true },
  errorCode: { type: String, default: null, maxlength: 64 },
  attempt: { type: Number, default: 1 },
  durationMs: { type: Number, default: 0 },
  inputTokens: { type: Number, default: 0 },
  outputTokens: { type: Number, default: 0 },
  cacheReadTokens: { type: Number, default: 0 },
  cacheWriteTokens: { type: Number, default: 0 },
  costEstimate: {
    usd: { type: Number, default: 0 },
    pricingKnown: { type: Boolean, default: true },
  },
  expiresAt: { type: Date, required: true },
}, { collection: 'social_ai_calls', timestamps: { createdAt: true, updatedAt: false }, versionKey: false });

socialAICallSchema.index({ createdAt: -1 });
socialAICallSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'retention' });

const SocialAICall = mongoose.models.SocialAICall || mongoose.model('SocialAICall', socialAICallSchema);
export default SocialAICall;
