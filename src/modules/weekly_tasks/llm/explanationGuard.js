/**
 * Output guard for Claude-written task text (design §2.2 step 9). Pure. A model reply for one task is accepted only if:
 *   - shape: title ≤ 90 chars, why ≤ 420, 2–6 steps of ≤ 240 chars each, all plain strings;
 *   - plain text: no markup, braces, URLs ("http", "www."), markdown links or e-mail addresses;
 *   - every NUMBER it contains is one the facts or the template already contain (or a small list number 1–10, or a
 *     bound the template states) — so it cannot invent rankings, counts, CTRs or dates;
 *   - every PATH ("/something") is one of the task's own paths;
 *   - every QUOTED phrase is one of the task's keywords or a phrase the template itself quotes;
 *   - no promises ("guarantee", "will rank", "#1 on Google", "instantly").
 * Anything else -> rejected with reasons, and the template text is used for that task.
 */
const MAX = Object.freeze({ title: 90, why: 420, step: 240, stepsMin: 2, stepsMax: 6 });
const BANNED = [/guarantee/i, /\bwill rank\b/i, /#1 on google/i, /\binstantly\b/i, /\bovernight\b/i];
const MARKUP = /[<>{}]|https?:|www\.|\]\(|\S+@\S+\.\S+/i;

export function numbersIn(text) {
  return (String(text || '').match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(',', '.')).map((n) => String(Number(n)));
}
export function pathsIn(text) {
  return (String(text || '').match(/(?:^|[\s(“"'])(\/[A-Za-z0-9._~%\-/]+)/g) || []).map((m) => m.trim().replace(/^[(“"']/, '')).map((p) => p.replace(/[.,;:!?)]+$/, ''));
}
export function quotesIn(text) {
  const out = [];
  const re = /[“"‘]([^”"’]{2,120})[”"’]/g;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[1].trim().toLowerCase());
  return out;
}

/** What a task's text may mention: numbers, paths, quoted phrases — from its facts and its template text. */
export function allowedFor(facts, template) {
  const blob = JSON.stringify(facts ?? {}) + ' ' + [template?.title, template?.why, ...(template?.steps || [])].join(' ');
  const numbers = new Set(numbersIn(blob));
  for (let i = 0; i <= 10; i += 1) numbers.add(String(i));
  // Percentages in facts are stored as 0–1 ratios; allow their % form with one decimal.
  for (const n of numbersIn(JSON.stringify(facts ?? {}))) {
    const x = Number(n);
    if (x > 0 && x < 1) { numbers.add(String(Math.round(x * 1000) / 10)); numbers.add(String(Math.round(x * 100))); }
  }
  const paths = new Set(pathsIn(blob).map((p) => p.toLowerCase()));
  for (const v of Object.values(facts?.paths || {})) paths.add(String(v).toLowerCase());
  for (const p of facts?.pagePaths || []) paths.add(String(p).toLowerCase());
  const quotes = new Set([...quotesIn(blob), ...((facts?.keywords || []).map((k) => String(k).toLowerCase()))]);
  return { numbers, paths, quotes };
}

/**
 * @returns {{ ok: true, value: { title, why, steps } } | { ok: false, reasons: string[] }}
 */
export function guardExplanation(out, { facts, template }) {
  const reasons = [];
  if (!out || typeof out !== 'object') return { ok: false, reasons: ['NOT_AN_OBJECT'] };
  const title = typeof out.title === 'string' ? out.title.replace(/\s+/g, ' ').trim() : '';
  const why = typeof out.why === 'string' ? out.why.replace(/\s+/g, ' ').trim() : '';
  const steps = Array.isArray(out.steps) ? out.steps.map((s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')).filter(Boolean) : [];
  if (!title || title.length > MAX.title) reasons.push('TITLE_LENGTH');
  if (!why || why.length > MAX.why) reasons.push('WHY_LENGTH');
  if (steps.length < MAX.stepsMin || steps.length > MAX.stepsMax || steps.some((s) => s.length > MAX.step)) reasons.push('STEPS_SHAPE');
  const all = [title, why, ...steps];
  if (all.some((t) => MARKUP.test(t))) reasons.push('MARKUP_OR_URL');
  if (all.some((t) => BANNED.some((re) => re.test(t)))) reasons.push('PROMISE');
  const allowed = allowedFor(facts, template);
  const badNumbers = all.flatMap(numbersIn).filter((n) => !allowed.numbers.has(n));
  if (badNumbers.length) reasons.push(`UNKNOWN_NUMBER:${[...new Set(badNumbers)].slice(0, 3).join(',')}`);
  const badPaths = all.flatMap(pathsIn).filter((p) => !allowed.paths.has(p.toLowerCase()));
  if (badPaths.length) reasons.push(`UNKNOWN_PATH:${badPaths.slice(0, 2).join(',')}`);
  const badQuotes = all.flatMap(quotesIn).filter((q) => !allowed.quotes.has(q));
  if (badQuotes.length) reasons.push('UNKNOWN_QUOTE');
  if (reasons.length) return { ok: false, reasons };
  return { ok: true, value: { title, why, steps } };
}

/** A borderline ordering reply must be a permutation of exactly the ids sent. */
export function guardOrdering(order, ids) {
  if (!Array.isArray(order) || order.length !== ids.length) return false;
  const want = new Set(ids.map(String));
  const seen = new Set();
  for (const x of order) {
    const k = String(x);
    if (!want.has(k) || seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

export default { guardExplanation, guardOrdering, allowedFor, numbersIn, pathsIn, quotesIn };
