/**
 * Calendar v5 - posting time and timezone, decided in code.
 *
 * Dates stay plain local calendar dates ("YYYY-MM-DD", as in v4), so a timezone or a daylight-saving change never moves a date.
 * Each post gets a LOCAL time ("HH:mm") in the brand's IANA timezone. The UTC instant is computed only when a post is
 * scheduled (localToUtc). Until Odito has the account's own data the time is labelled a "starting estimate".
 *
 * Pure: no AI, no database.
 */

export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const DEFAULT_POST_TIME = '18:00';
export const TIME_BASIS = Object.freeze({ STARTING_ESTIMATE: 'starting_estimate', OWN_DATA: 'own_data', USER: 'user' });

/** True for a timezone the runtime knows ("Asia/Kolkata", "America/New_York", "UTC"). */
export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** The canonical spelling of a valid timezone ("asia/kolkata" -> "Asia/Kolkata"), or null. */
export function canonicalTimeZone(tz) {
  if (!isValidTimeZone(tz)) return null;
  const given = tz.trim();
  const resolved = new Intl.DateTimeFormat('en-US', { timeZone: given }).resolvedOptions().timeZone;
  if (resolved.toLowerCase() === given.toLowerCase()) return resolved;
  // the runtime may resolve a current name to an old alias (Asia/Kolkata -> Asia/Calcutta): keep the name the user chose, cased properly
  const cased = given.split('/').map((part) => part.replace(/(^|[_-])([a-z])/g, (_, sep, c) => sep + c.toUpperCase())).join('/');
  return isValidTimeZone(cased) ? cased : given;
}

const pad = (n) => String(n).padStart(2, '0');

/**
 * The start of the first time window the strategy recommends, as "HH:mm", or null when none can be read.
 * Reads "18:00-20:00", "6-8 PM", "7pm", "12:30 pm - 2 pm", "Evenings 7:30-9pm". A bare hour with no am/pm and no
 * minutes is ambiguous unless a pm/am follows later in the same window ("6-8 PM" -> 18:00).
 */
export function timeFromWindows(windows = []) {
  for (const w of windows || []) {
    if (typeof w !== 'string') continue;
    const m = w.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/i);
    if (!m) continue;
    let hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    let meridiem = m[3] ? m[3][0].toLowerCase() : null;
    if (!meridiem) {
      const later = w.slice(m.index + m[0].length).match(/\b(am|pm|a\.m\.|p\.m\.)/i);
      if (later) meridiem = later[1][0].toLowerCase();
    }
    if (meridiem === 'p' && hour < 12) hour += 12;
    if (meridiem === 'a' && hour === 12) hour = 0;
    if (!meridiem && !m[2] && hour < 7) continue; // "6" alone could be 6 am or 6 pm: do not guess
    if (hour > 23 || minute > 59) continue;
    return `${pad(hour)}:${pad(minute)}`;
  }
  return null;
}

/** The posting time for every slot of a plan: the strategy's first window, else 18:00. Always a starting estimate in v5.0. */
export function planPostTime(strategy) {
  const fromStrategy = timeFromWindows(strategy?.postingStrategy?.recommendedTimeWindows || []);
  return { postTime: fromStrategy || DEFAULT_POST_TIME, timeBasis: TIME_BASIS.STARTING_ESTIMATE };
}

/** The offset (ms) of `tz` from UTC at the instant `utcMs`. */
function offsetMs(utcMs, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * The UTC instant (ISO string) of a local date + time in `tz`. Daylight saving is handled by the runtime's tz data:
 * a time that does not exist (the spring-forward gap) moves forward by the gap; a time that exists twice takes the first.
 * Returns null for a bad input.
 */
export function localToUtc(date, time, tz) {
  const dm = typeof date === 'string' && date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = typeof time === 'string' && time.match(TIME_RE);
  if (!dm || !tm || !isValidTimeZone(tz)) return null;
  const wall = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]));
  if (new Date(wall).toISOString().slice(0, 10) !== date) return null; // not a real date (Feb 30)
  // two passes settle the offset on either side of a transition
  const first = wall - offsetMs(wall, tz);
  const second = wall - offsetMs(first, tz);
  if (second + offsetMs(second, tz) === wall) return new Date(second).toISOString();
  if (first + offsetMs(first, tz) === wall) return new Date(first).toISOString();
  // the wall time falls in a spring-forward gap: the later candidate is the same wall time moved forward by the gap
  return new Date(Math.max(first, second)).toISOString();
}

export default { TIME_RE, DEFAULT_POST_TIME, TIME_BASIS, isValidTimeZone, canonicalTimeZone, timeFromWindows, planPostTime, localToUtc };
