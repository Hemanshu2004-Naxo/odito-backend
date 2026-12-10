/**
 * Calendar v5 - "no similar posts" (plan fix 7). Checked on the month plan's 12 rows AND last month's posts, before any
 * post-detail call is paid for.
 *
 * Language-neutral: Unicode word tokens (letters, combining marks and digits, so Devanagari matras stay inside the word)
 * plus character trigrams of the whole topic (catches the same words with different endings or spellings,
 * "बढ़ाएं" / "बढ़ाएँ"). English stop words are dropped from the token set; other languages keep every token,
 * and short tokens (1 character) are dropped everywhere.
 *
 * score = max(token Jaccard, trigram Dice). Two topics are "similar" at >= SIMILARITY_THRESHOLD (0.45, set on hand-made English,
 * Hindi and Marathi pairs: the same topic reworded scores 0.48-0.81, different topics 0-0.13; see v5Pure.test.js).
 *
 * Pure: no AI, no database.
 */

export const SIMILARITY_THRESHOLD = 0.45;

const STOP = new Set(('a an and are as at be by can do does for from how i if in into is it its me my of on or our so than that the their them '
  + 'these this those to vs was we what when where which who why will with you your yours not no more most just get got').split(' '));

const WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;

/** NFC, lower case, punctuation folded to spaces. */
export function normalizeTopic(text) {
  return String(text || '').normalize('NFC').toLocaleLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

/** Content words of a topic. */
export function topicTokens(text) {
  return [...new Set((normalizeTopic(text).match(WORD_RE) || []).filter((w) => [...w].length > 1 && !STOP.has(w)))];
}

/** Character trigrams of the content words joined by one space (code points, so a combining mark counts as a character). */
export function topicTrigrams(text) {
  const chars = [...` ${topicTokens(text).join(' ')} `];
  const out = new Set();
  for (let i = 0; i + 3 <= chars.length; i += 1) out.add(chars.slice(i, i + 3).join(''));
  return out;
}

const jaccard = (a, b) => {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
};
const dice = (a, b) => {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return (2 * inter) / (a.size + b.size);
};

/** 0..1 similarity of two topics. */
export function topicSimilarity(a, b) {
  const ta = new Set(topicTokens(a));
  const tb = new Set(topicTokens(b));
  if (!ta.size || !tb.size) return 0;
  return Math.round(Math.max(jaccard(ta, tb), dice(topicTrigrams(a), topicTrigrams(b))) * 1000) / 1000;
}

/**
 * Pairs of similar topics among the rows, and between a row and an earlier post.
 *   rows        [{ slot, topic }]
 *   priorTopics [{ topic, date }]   last month's posts
 * Returns [{ slot, otherSlot|null, otherTopic, priorDate|null, score }] - one entry per similar pair (the later row carries it).
 */
export function findSimilarTopics(rows, priorTopics = [], threshold = SIMILARITY_THRESHOLD) {
  const out = [];
  rows.forEach((row, i) => {
    for (let j = 0; j < i; j += 1) {
      const score = topicSimilarity(row.topic, rows[j].topic);
      if (score >= threshold) out.push({ slot: row.slot, otherSlot: rows[j].slot, otherTopic: rows[j].topic, priorDate: null, score });
    }
    for (const prior of priorTopics) {
      const score = topicSimilarity(row.topic, prior.topic);
      if (score >= threshold) out.push({ slot: row.slot, otherSlot: null, otherTopic: prior.topic, priorDate: prior.date || null, score });
    }
  });
  return out;
}

export default { SIMILARITY_THRESHOLD, normalizeTopic, topicTokens, topicTrigrams, topicSimilarity, findSimilarTopics };
