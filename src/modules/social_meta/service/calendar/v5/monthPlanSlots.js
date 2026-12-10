import { validateCalendarInput, buildSlots, allocatePillars, assignPlatforms } from '../calendarPlanner.js';
import { CALENDAR_V5_MONTHS } from '../calendarConfig.js';
import { validateFormatMix, assignFormats, adjacencyReport, countFormats, defaultFormatMix } from './formatPlan.js';
import { canonicalTimeZone, planPostTime } from './postTime.js';
import { validateKeyDates, validateOffers, attachKeyDates } from './requestInputs.js';

/**
 * Calendar v5 - the month plan request and its slots, ALL decided in code before any AI call:
 * dates (v4's seeded weekday planner), pillar (largest remainder), platforms, format (the mix, no adjacent repeats),
 * local posting time in the brand's timezone, and the key date of each slot.
 *
 * Pure: no AI, no database.
 */

const REQUEST_KEYS = ['startDate', 'postsPerWeek', 'platforms', 'distributionMode', 'formatMix', 'timezone', 'keyDates', 'offers'];
const bad = (code, message) => ({ error: { code, message } });

/**
 * Validates a month plan request. `profileTimezone` prefills the timezone. Returns { value } or { error }.
 * value: { startDate, endDate, months, postsPerWeek, platforms, distributionMode, formatMix, timezone, keyDates, offers, totalPosts }
 */
export function validateMonthPlanRequest(body, { today, profileTimezone = null, recommendedDays = [] } = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return bad('INVALID_BODY', 'The request body must be an object.');
  const { projectId: _projectId, ...fields } = body;
  for (const key of Object.keys(fields)) if (!REQUEST_KEYS.includes(key)) return bad('UNKNOWN_FIELD', `"${key}" is not a month plan setting.`);

  const base = validateCalendarInput({
    startDate: fields.startDate, months: CALENDAR_V5_MONTHS, postsPerWeek: fields.postsPerWeek === undefined ? 3 : fields.postsPerWeek,
    platforms: fields.platforms, ...(fields.distributionMode !== undefined ? { distributionMode: fields.distributionMode } : {}),
  }, { today });
  if (base.error) return base;
  const { startDate, endDate, months, postsPerWeek, platforms, distributionMode } = base.value;

  const timezone = canonicalTimeZone(fields.timezone === undefined || fields.timezone === null || fields.timezone === '' ? profileTimezone : fields.timezone);
  if (!timezone) return bad('INVALID_TIMEZONE', 'Choose the timezone your posts go out in (for example Asia/Kolkata).');

  const totalPosts = buildSlots({ startDate, endDate, postsPerWeek, recommendedDays }).length;
  if (!totalPosts) return bad('INVALID_DATE_RANGE', 'That month has no posting days.');
  const mix = validateFormatMix(fields.formatMix, { total: totalPosts });
  if (mix.error) return mix;
  const keyDates = validateKeyDates(fields.keyDates, { startDate, endDate });
  if (keyDates.error) return keyDates;
  const offers = validateOffers(fields.offers);
  if (offers.error) return offers;

  return {
    value: {
      startDate, endDate, months, postsPerWeek, platforms, distributionMode,
      formatMix: mix.value, timezone, keyDates: keyDates.value, offers: offers.value, totalPosts,
    },
  };
}

/**
 * The slots of a validated request: [{ slot, date, weekday, postTime, timeBasis, format, pillar, platforms, occasion }],
 * plus the pillar distribution, the real format counts, adjacency and the key dates no post is near.
 * Deterministic for a seed.
 */
export function planMonthSlots(request, strategy, seed = '') {
  const recommendedDays = strategy?.postingStrategy?.recommendedDays || [];
  const base = buildSlots({ startDate: request.startDate, endDate: request.endDate, postsPerWeek: request.postsPerWeek, recommendedDays, seed });
  const pillars = allocatePillars(base, strategy?.contentPillars || []);
  const platforms = assignPlatforms(base, request.platforms, request.distributionMode, strategy?.platformStrategy || [], seed);
  const { formats, adjacentRepeats } = assignFormats(base.length, request.formatMix);
  const { postTime, timeBasis } = planPostTime(strategy);
  const { occasions, unplaced } = attachKeyDates(base, request.keyDates || []);
  const slots = base.map((s, i) => ({
    slot: i,
    date: s.date,
    weekday: s.dayOfWeek,
    postTime,
    timeBasis,
    format: formats[i],
    pillar: pillars.assignments[i] || null,
    // ai_optimized with an old strategy (no per-platform plan): every selected platform; the user can change it per post later
    platforms: platforms ? platforms[i] : [...request.platforms],
    occasion: occasions[i],
  }));
  return { slots, pillarDistribution: pillars.distribution, formatCounts: countFormats(slots), adjacentRepeats, adjacency: adjacencyReport(slots), unplacedKeyDates: unplaced };
}

/** What the create form shows before anything is generated: the default mix and the posts in the month. */
export function previewMonthPlan(body, options = {}) {
  const fields = body && typeof body === 'object' ? body : {};
  const checked = validateMonthPlanRequest(fields, options);
  if (checked.error) return checked;
  return { value: { ...checked.value, defaultFormatMix: defaultFormatMix() } };
}

export default { validateMonthPlanRequest, planMonthSlots, previewMonthPlan };
