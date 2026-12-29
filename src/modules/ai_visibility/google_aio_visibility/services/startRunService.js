import { LoggerUtil } from '../../../../utils/LoggerUtil.js';
import AiVisibilityQuestionSet from '../../shared/questions/models/AiVisibilityQuestionSet.js';
import { QUESTION_STATUS } from '../../shared/questions/config/questionConfig.js';
import { buildBusinessProfile } from '../../shared/services/businessProfileService.js';
import { getGoogleAioConfig, GOOGLE_AIO_ENDPOINTS, PRIORITY } from '../config/googleAioConfig.js';
import { selectQuestions, QuestionSelectionError } from '../selection/questionSelection.js';
import { resolveLocation, LocationConfigError, LOCATION_ERROR } from '../location/locationResolver.js';
import { buildSerpSettings, RequestConfigError } from '../provider/requestBuilder.js';
import { getClaudeConfig, CLAUDE_ENDPOINT_PATH } from '../claude/claudeConfig.js';
import mongoose from 'mongoose';
import { getAutoConfig, autoOnFor } from '../../auto_profile/config.js';
import * as runs from './runService.js';
import { reserveSpend, settleSpend } from './spendLimits.js';
import { emitGoogleAioEvent } from './events.js';
import { kick } from '../workers/runWorker.js';

/**
 * Starting a run, by the user or by the automatic flow (auto_profile/autoRunService.js). Everything that can be checked
 * WITHOUT a paid request is checked here, so a bad configuration is refused with a clear reason before anything is queued:
 *
 *   enabled -> daily limit -> profile (no city conflict) -> approved question set -> 3 to 6 valid unique questions
 *   -> verified location code -> device/language -> create (one active run per project) -> kick
 *
 * A client can only name a device and (optionally) the question ids from the approved set. Location, language, depth and
 * every limit come from the stored profile and server configuration.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const refuse = (reason, extra = {}) => ({ scheduled: false, reason, ...extra });

export async function checkRunLimits({ projectId, now = new Date(), config = getGoogleAioConfig(), Model }) {
  if (!config.limitsEnabled) return null;
  const count = await runs.countRunsSince({ projectId, since: new Date(now.getTime() - DAY_MS), ...(Model ? { Model } : {}) });
  return count >= config.maxRunsPerProjectPerDay ? { code: 'PROJECT_DAILY_LIMIT', message: 'The daily Google AI Overview run limit for this project has been reached' } : null;
}

/** The approved set a run may use. The id is only a lookup key, scoped to the project and required to be approved. */
export async function resolveApprovedQuestionSet({ projectId }, { QuestionSetModel = AiVisibilityQuestionSet } = {}) {
  const set = await QuestionSetModel.findOne({ projectId, status: QUESTION_STATUS.APPROVED }).lean();
  return set ? { ok: true, set } : { ok: false, reason: 'NO_APPROVED_QUESTION_SET' };
}

/**
 * Dry run of everything start does except creating the run: what the next run WOULD ask and where. Used by the Questions page.
 * Never calls the paid provider (the location list is a free, cached call).
 */
export async function previewRun({ projectId, questionIds = null, device = 'desktop' }, deps = {}) {
  const config = deps.config || getGoogleAioConfig();
  const build = deps.buildProfile || buildBusinessProfile;
  const profile = await build(String(projectId));
  if ((profile.warnings || []).includes('location_conflict')) return refuse('PROFILE_LOCATION_CONFLICT', { details: { conflicts: profile.market.conflicts } });
  const resolved = await resolveApprovedQuestionSet({ projectId }, { QuestionSetModel: deps.QuestionSetModel });
  if (!resolved.ok) return refuse(resolved.reason);
  let selection;
  try {
    selection = selectQuestions(resolved.set, profile, { questionIds });
  } catch (error) {
    if (error instanceof QuestionSelectionError) return refuse(error.code, { message: error.message, details: error.details });
    throw error;
  }
  let location;
  let location_error = null;
  try {
    if (resolved.set.market) ({ location, snapshot: selection.snapshot } = await placeQuestions(selection.snapshot, resolved.set.market, deps));
    else location = await resolveLocation(profile.market, { loadLocations: deps.loadLocations });
  } catch (error) {
    if (!(error instanceof LocationConfigError)) throw error;
    location_error = { code: error.code, message: error.message, details: error.details };
  }
  let serp = null;
  if (location) {
    try {
      serp = buildSerpSettings({ locationCode: location.locationCode, languageCode: languageOf(resolved.set, profile), device }, config);
    } catch (error) {
      if (!(error instanceof RequestConfigError) && error?.code !== 'UNSUPPORTED_SERP_DEVICE') throw error;
      return refuse(error.code === 'UNSUPPORTED_SERP_DEVICE' ? 'DEVICE_NOT_SUPPORTED' : error.code, { message: error.message });
    }
  }
  return { ok: true, set: resolved.set, profile, selection, location, locationError: location_error, serp };
}

/**
 * Automatic sets ask some questions in the city and some in the country; the set says which. A city Google does not list (or lists more
 * than once) is asked from the whole country: the question still names the city, and the stored location says where it was asked from.
 */
async function placeQuestions(snapshot, market, deps) {
  const opts = { loadLocations: deps.loadLocations };
  const country = await resolveLocation({ effectiveScope: 'national', countryCode: market.countryCode }, opts);
  let city = null;
  if (market.city && snapshot.some((q) => q.level === 'city')) {
    try {
      city = await resolveLocation({ effectiveScope: 'local', city: market.city, state: market.state, countryCode: market.countryCode }, opts);
    } catch (error) {
      if (![LOCATION_ERROR.NOT_FOUND, LOCATION_ERROR.AMBIGUOUS].includes(error?.code)) throw error;
      city = { ...country, method: 'country_for_city' };
    }
  }
  const at = (q) => (q.level === 'city' && city ? city : country);
  return { location: city || country, snapshot: snapshot.map((q) => ({ ...q, locationCode: at(q).locationCode, locationName: at(q).locationName })) };
}

/** DataForSEO language codes are primary subtags ("en", "hi"). The set's language is what the questions are actually written in. */
const languageOf = (set, profile) => String(set.language || profile.market.language || 'en').toLowerCase().slice(0, 2);

/** The most a run may cost: the run cap, or less when it has only Google questions (each may be sent up to three times). */
export const spendCapOf = ({ questions, useClaude, config }) => Math.round((useClaude ? config.maxRunCost : Math.min(config.maxRunCost, questions * config.callReserve * 3)) * 1e6) / 1e6;

export async function startManualRun({ projectId, userId, questionIds = null, device = 'desktop', includeClaude = false, trigger = 'manual', runId = null, alreadySpent = 0 }, deps = {}) {
  const config = deps.config || getGoogleAioConfig();
  // Claude is an opt-in add-on (one more paid request per question). If the operator has switched it off, the run is simply a Google-only run.
  const claudeConfig = deps.claudeConfig || getClaudeConfig();
  const useClaude = Boolean(includeClaude) && claudeConfig.allowed;
  const now = deps.now || (() => new Date());
  if (!config.enabled) return refuse('DISABLED');

  const limit = await checkRunLimits({ projectId, now: now(), config, Model: deps.Model });
  if (limit) return refuse(limit.code, { limit });

  const preview = await previewRun({ projectId, questionIds, device }, deps);
  if (!preview.ok) return preview;
  if (preview.locationError) return refuse(preview.locationError.code, { message: preview.locationError.message, details: preview.locationError.details });

  const { set, selection, serp, location } = preview;
  // The money is reserved before anything is queued, so runs that start together cannot pass a daily limit.
  // The automatic flow chooses the id beforehand, so a restart finds its run instead of starting a second one.
  const id = runId ? new mongoose.Types.ObjectId(String(runId)) : new mongoose.Types.ObjectId();
  const spendCap = Math.max(0, Math.round((spendCapOf({ questions: selection.snapshot.length, useClaude, config }) - alreadySpent) * 1e6) / 1e6);
  const spend = await (deps.reserve || reserveSpend)({ id: String(id), userId: String(userId), projectId, amount: spendCap, now: now() });
  if (!spend.ok) return refuse(spend.code, { details: { availableAt: spend.availableAt } });

  const created = await createOrRelease(id, () => runs.createRun({
    id, trigger, projectId, userId, questionSetId: set._id, questionSetVersion: set.version, selectionMode: selection.mode, questionSnapshot: selection.snapshot,
    serp: { ...serp, locationName: location.locationName, locationMethod: location.method },
    policy: {
      // Listing the businesses named in the answers belongs to the automatic flow; it is off while that is off.
      findCompanies: trigger !== 'manual' || autoOnFor(getAutoConfig(), projectId),
      questionsPerRun: selection.snapshot.length, endpoint: GOOGLE_AIO_ENDPOINTS[config.method], method: config.method, priority: trigger === 'manual' ? PRIORITY.HIGH : PRIORITY.NORMAL, spendCap, maxRetries: config.maxRetries, timeoutMs: config.timeoutMs,
      maxConcurrentQuestions: config.maxConcurrentQuestions, maxRunCost: config.maxRunCost, costUnit: config.costUnit,
      claude: useClaude ? { endpoint: CLAUDE_ENDPOINT_PATH, model: claudeConfig.modelName, maxOutputTokens: claudeConfig.maxOutputTokens, temperature: claudeConfig.temperature, webSearch: claudeConfig.webSearch } : null,
    },
    options: { claude: useClaude },
  }, { Model: deps.Model }), deps);
  if (!created.created) return refuse('ACTIVE_RUN_EXISTS', { run: created.activeRun });

  LoggerUtil.info('Google AI Overview visibility: run queued', { projectId: String(projectId), device: serp.device, locationCode: serp.locationCode, questions: selection.snapshot.length, trigger, claude: useClaude });
  (deps.emit || emitGoogleAioEvent)('started', created.run);
  (deps.kick || kick)(String(created.run._id));
  return { scheduled: true, reason: null, run: created.run };
}

/** Whatever stops the run from being created gives the reserved money back. */
async function createOrRelease(id, create, deps) {
  let created = null;
  try {
    created = await create();
    return created;
  } finally {
    if (!created?.created) await (deps.settle || settleSpend)({ id: String(id), total: 0 }).catch(() => {});
  }
}

export default { startManualRun, previewRun, resolveApprovedQuestionSet, checkRunLimits };
