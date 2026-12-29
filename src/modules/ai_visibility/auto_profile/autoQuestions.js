import crypto from 'crypto';
import SeoProject from '../../app_user/model/SeoProject.js';
import SocialBusinessProfile from '../../social_meta/model/SocialBusinessProfile.js';
import AiVisibilityQuestionSet from '../shared/questions/models/AiVisibilityQuestionSet.js';
import { GROUPS, GENERATED_BY, QUESTION_STATUS } from '../shared/questions/config/questionConfig.js';
import { createDraft, approveQuestionSet, discardDraft, getApprovedQuestionSet } from '../shared/questions/services/questionSetService.js';
import { buildQuestionInputs } from '../shared/questions/services/questionInputs.js';
import { normalizeBusinessProfile } from '../shared/services/businessProfileService.js';
import AutoProfile from './models/AiVisibilityAutoProfile.js';
import { QUESTION_COUNT, planMarkets, forbiddenWords, factList } from './questionRules.js';
import { writeQuestions, QUESTION_PROMPT_VERSION } from './questionWriter.js';

/**
 * The approved question set of a project, written automatically when there is none. A set the customer approved or edited is always used
 * as it is. Fewer than 3 good questions is not a set: the customer is asked for their services instead.
 * @returns {Promise<{ status: 'ready'|'needs_country'|'needs_services', set?: object, kept?: number }>}
 */
export async function ensureQuestionSet({ projectId, userId = null }, deps) {
  const { config, now = () => new Date(), onCost = async () => {} } = deps;
  const approved = await getApprovedQuestionSet(projectId);
  if (approved) return { status: 'ready', set: approved };
  // Written, but the process stopped before it was approved: already paid for.
  const written = await AiVisibilityQuestionSet.findOne({ projectId, status: QUESTION_STATUS.DRAFT, generatedBy: GENERATED_BY.CLAUDE, autoApproved: true }).sort({ version: -1 }).lean();
  if (written) return { status: 'ready', set: await approve({ projectId, setId: written._id, now }) };

  const [project, social, auto] = await Promise.all([
    SeoProject.findOne({ _id: projectId, is_deleted: { $ne: true } }).lean(),
    SocialBusinessProfile.findOne({ project_id: projectId }).select('services competitors').lean().catch(() => null),
    AutoProfile.findOne({ projectId }).select('scope').lean(),
  ]);
  if (!project) throw Object.assign(new Error('PROJECT_NOT_FOUND'), { code: 'PROJECT_NOT_FOUND' });
  const profile = normalizeBusinessProfile({ project, socialProfile: social });
  const market = planMarkets({ project, scope: auto?.scope || null, social });
  if (!market) return { status: 'needs_country' };
  const forbidden = forbiddenWords(profile);
  const facts = factList(profile, forbidden);
  if (!facts.some((f) => f.kind === 'service')) return { status: 'needs_services', kept: 0 };

  let out;
  try {
    out = await writeQuestions({ facts, market, forbidden }, { config, ctx: { userId: userId ? String(userId) : null, projectId: String(projectId) }, send: deps.send, sleep: deps.sleep, beforeSend: deps.beforeSend });
  } catch (error) {
    await onCost(error?.cost || 0);
    throw error;
  }
  await onCost(out.cost);
  if (out.questions.length < QUESTION_COUNT.min) return { status: 'needs_services', kept: out.questions.length };

  const generated = {
    profileHash: profile.profileHash, generatorVersion: QUESTION_PROMPT_VERSION, inputs: buildQuestionInputs(profile).inputs, language: market.language, generatedBy: GENERATED_BY.CLAUDE, autoApproved: true, model: config.model,
    market: { split: market.split, city: market.city, state: market.state, countryCode: market.countryCode, countryName: market.countryName },
    questions: out.questions.map((q) => ({
      id: crypto.randomUUID(), group: GROUPS.VISIBILITY, type: q.type, intent: q.intent, text: q.text, level: q.level, location: q.level === 'city' ? market.city : null, facts: q.facts,
      language: market.language, source: 'claude', priority: 'medium', enabled: true,
    })),
    missingBusinessInformation: [], warnings: out.questions.length < QUESTION_COUNT.max ? ['FEWER_THAN_SIX_QUESTIONS'] : [],
    generationReport: { asked: QUESTION_COUNT.max, accepted: out.questions.length, rejected: out.rejected.slice(0, 40) }, tokenUsage: undefined,
  };
  const draft = await createDraft({ profile, userId }, { now, generate: async () => generated });
  return { status: 'ready', set: await approve({ projectId, setId: draft._id, now }) };
}

/** The customer may have approved their own set while ours was being written: theirs wins. */
async function approve({ projectId, setId, now }) {
  const theirs = await getApprovedQuestionSet(projectId);
  if (theirs) { await discardDraft({ projectId, setId }).catch(() => {}); return theirs; }
  return approveQuestionSet({ projectId, setId, userId: null, now });
}

export default { ensureQuestionSet };
