/**
 * ISO weeks in a project's timezone. Pure (Intl only, no dependency).
 *
 *   weekKeyFor(date, tz)   -> '2026-W49'  (ISO 8601 week of the LOCAL calendar date in tz)
 *   weekPeriod(date, tz)   -> { weekKey, periodStart, periodEnd }  UTC instants of local Monday 00:00 .. next Monday 00:00
 *   resolveTimezone(...)   -> project override -> owner User.timezone -> env default -> 'UTC' (design §9)
 */
const DAY = 24 * 60 * 60 * 1000;

export function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export function resolveTimezone({ projectTimezone = null, ownerTimezone = null, envDefault = null } = {}) {
  for (const tz of [projectTimezone, ownerTimezone, envDefault]) if (isValidTimezone(tz)) return tz;
  return 'UTC';
}

/** Local calendar parts of an instant in tz. */
function localParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second };
}

/** Offset (ms) of tz at an instant: local wall time minus UTC. */
function offsetAt(date, tz) {
  const p = localParts(date, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(date.getTime() / 1000) * 1000;
}

/** UTC instant of a local wall time (y, m, d, h, min) in tz. Two passes handle DST edges. */
export function localWallToUtc(y, m, d, h, min, tz) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  let t = guess - offsetAt(new Date(guess), tz);
  t = guess - offsetAt(new Date(t), tz);
  return new Date(t);
}
const localMidnightToUtc = (y, m, d, tz) => localWallToUtc(y, m, d, 0, 0, tz);

/**
 * The project's weekly slot inside a week period: ISO day (1 = Monday) at "HH:mm" local time, as a UTC instant.
 * @param {{ periodStart: Date }} period  from weekPeriod()
 */
export function slotFor(period, tz = 'UTC', dayOfWeek = 1, localTime = '07:00') {
  const p = localParts(new Date(period.periodStart), tz); // local Monday 00:00
  const [hh, mm] = String(localTime || '07:00').split(':').map((x) => Number(x));
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d) + (Math.min(7, Math.max(1, dayOfWeek)) - 1) * DAY);
  return localWallToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), Number.isInteger(hh) ? hh : 7, Number.isInteger(mm) ? mm : 0, tz);
}

/** ISO week-year and week of a calendar date (no timezone involved). */
function isoWeekOf(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay() || 7;            // Mon=1..Sun=7
  date.setUTCDate(date.getUTCDate() + 4 - dow);  // Thursday of this week decides the year
  const year = date.getUTCFullYear();
  const week = Math.ceil(((date - Date.UTC(year, 0, 1)) / DAY + 1) / 7);
  return { year, week };
}

export function weekKeyFor(date, tz = 'UTC') {
  const p = localParts(date, tz);
  const { year, week } = isoWeekOf(p.y, p.m, p.d);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export function weekPeriod(date, tz = 'UTC') {
  const p = localParts(date, tz);
  const local = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const dow = local.getUTCDay() || 7;
  const monday = new Date(local.getTime() - (dow - 1) * DAY);
  const nextMonday = new Date(monday.getTime() + 7 * DAY);
  return {
    weekKey: weekKeyFor(date, tz),
    periodStart: localMidnightToUtc(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate(), tz),
    periodEnd: localMidnightToUtc(nextMonday.getUTCFullYear(), nextMonday.getUTCMonth() + 1, nextMonday.getUTCDate(), tz),
  };
}

export function ageDays(at, now = new Date()) {
  if (!at) return null;
  const t = new Date(at).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round(((now.getTime() - t) / DAY) * 10) / 10);
}

export default { weekKeyFor, weekPeriod, resolveTimezone, isValidTimezone, ageDays, slotFor, localWallToUtc };
