/**
 * Calendar v5 - what the user tells Odito about THIS month (plan fix 5): key dates, offers and launches.
 * They are the only dates, offers and launches a post may mention. Each key date is attached in code to one slot.
 *
 * Pure: no AI, no database.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const KEY_DATE_TYPES = Object.freeze(['event', 'offer', 'launch', 'holiday', 'other']);
export const REQUEST_LIMITS = Object.freeze({ keyDates: 10, offers: 5, name: 80, details: 240, nearDays: 3 });

const isDate = (v) => typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const ms = (d) => Date.parse(`${d}T00:00:00Z`);
const bad = (code, message) => ({ error: { code, message } });

function cleanText(value, label, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw Object.assign(new Error(`${label} is required.`), { code: 'INVALID_INPUT' });
    return null;
  }
  if (typeof value !== 'string') throw Object.assign(new Error(`${label} must be text.`), { code: 'INVALID_INPUT' });
  const text = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (CONTROL_RE.test(text)) throw Object.assign(new Error(`${label} contains characters that are not allowed.`), { code: 'INVALID_INPUT' });
  if (text.length > max) throw Object.assign(new Error(`${label} must be at most ${max} characters.`), { code: 'INVALID_INPUT' });
  if (required && !text) throw Object.assign(new Error(`${label} is required.`), { code: 'INVALID_INPUT' });
  return text || null;
}

/** Key dates inside the month: [{ date, name, type, details }]. Returns { value } or { error }. */
export function validateKeyDates(list, { startDate, endDate }) {
  if (list === undefined || list === null) return { value: [] };
  if (!Array.isArray(list)) return bad('INVALID_KEY_DATES', 'keyDates must be a list.');
  if (list.length > REQUEST_LIMITS.keyDates) return bad('INVALID_KEY_DATES', `Add at most ${REQUEST_LIMITS.keyDates} key dates.`);
  try {
    const value = list.map((k, i) => {
      if (!k || typeof k !== 'object' || Array.isArray(k)) throw Object.assign(new Error(`Key date ${i + 1} must be an object.`), { code: 'INVALID_INPUT' });
      if (!isDate(k.date)) throw Object.assign(new Error(`Key date ${i + 1} needs a real date like 2027-01-26.`), { code: 'INVALID_INPUT' });
      if (ms(k.date) < ms(startDate) || ms(k.date) > ms(endDate)) throw Object.assign(new Error(`Key date ${i + 1} (${k.date}) is outside this month (${startDate} to ${endDate}).`), { code: 'INVALID_INPUT' });
      const type = k.type === undefined ? 'event' : k.type;
      if (!KEY_DATE_TYPES.includes(type)) throw Object.assign(new Error(`Key date ${i + 1}: type must be one of ${KEY_DATE_TYPES.join(', ')}.`), { code: 'INVALID_INPUT' });
      return { date: k.date, name: cleanText(k.name, `Key date ${i + 1} name`, REQUEST_LIMITS.name, { required: true }), type, details: cleanText(k.details, `Key date ${i + 1} details`, REQUEST_LIMITS.details) };
    });
    return { value: value.sort((a, b) => a.date.localeCompare(b.date)) };
  } catch (error) {
    return bad('INVALID_KEY_DATES', error.message);
  }
}

/** Offers and launches this month: [{ name, details, validUntil }]. The only offers a post may mention. Returns { value } or { error }. */
export function validateOffers(list) {
  if (list === undefined || list === null) return { value: [] };
  if (!Array.isArray(list)) return bad('INVALID_OFFERS', 'offers must be a list.');
  if (list.length > REQUEST_LIMITS.offers) return bad('INVALID_OFFERS', `Add at most ${REQUEST_LIMITS.offers} offers.`);
  try {
    const names = new Set();
    const value = list.map((o, i) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) throw Object.assign(new Error(`Offer ${i + 1} must be an object.`), { code: 'INVALID_INPUT' });
      const name = cleanText(o.name, `Offer ${i + 1} name`, REQUEST_LIMITS.name, { required: true });
      if (names.has(name.toLowerCase())) throw Object.assign(new Error(`Offer "${name}" is listed twice.`), { code: 'INVALID_INPUT' });
      names.add(name.toLowerCase());
      if (o.validUntil !== undefined && o.validUntil !== null && !isDate(o.validUntil)) throw Object.assign(new Error(`Offer ${i + 1}: validUntil must be a date like 2027-01-31.`), { code: 'INVALID_INPUT' });
      return { name, details: cleanText(o.details, `Offer ${i + 1} details`, REQUEST_LIMITS.details), validUntil: o.validUntil || null };
    });
    return { value };
  } catch (error) {
    return bad('INVALID_OFFERS', error.message);
  }
}

/**
 * Attaches each key date to ONE slot: the slot on that date, else the nearest slot up to 3 days BEFORE it (a post announces
 * what is coming), else the nearest up to 3 days after. A slot carries at most one key date (the first, by date). A key date
 * with no slot near it is returned in `unplaced`, so the user can see it and move a post. Returns { occasions[], unplaced[] }
 * where occasions[i] is the key date of slots[i] or null.
 */
export function attachKeyDates(slots, keyDates = []) {
  const occasions = slots.map(() => null);
  const unplaced = [];
  for (const k of keyDates) {
    const target = ms(k.date);
    const candidates = slots
      .map((s, i) => ({ i, diff: (ms(s.date) - target) / DAY_MS }))
      .filter((c) => occasions[c.i] === null && Math.abs(c.diff) <= REQUEST_LIMITS.nearDays)
      // on the day, then before (closest first), then after (closest first)
      .sort((a, b) => (a.diff === 0 ? -1 : 0) - (b.diff === 0 ? -1 : 0) || (a.diff < 0 ? 0 : 1) - (b.diff < 0 ? 0 : 1) || Math.abs(a.diff) - Math.abs(b.diff));
    if (!candidates.length) { unplaced.push(k); continue; }
    occasions[candidates[0].i] = { ...k };
  }
  return { occasions, unplaced };
}

export default { KEY_DATE_TYPES, REQUEST_LIMITS, validateKeyDates, validateOffers, attachKeyDates };
