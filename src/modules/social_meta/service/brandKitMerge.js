/**
 * Brand Kit merged fields (pure, no I/O).
 *
 * The Brand Kit used to ask for the same kind of thing in several fields. Three new fields replace them:
 *   voiceNotes   <- brand.voice, toneOfVoice.secondary ("other tone notes"), brand.personality
 *   whyChooseUs  <- uniqueSellingPoints, brand.keyMessages
 *   aiNotes      <- additionalInstructions, brand.additionalInstructions, brand.preferredWords
 *
 * Stored value null = the user has never saved the new field: the old fields keep feeding the AI exactly as before, and the
 * form shows them combined (one line each, duplicates removed, nothing cut). Once the user saves the new field — even as
 * empty — it is the ONLY source for the AI: the old values stay in the database (nothing is deleted) but are no longer
 * read, so the same text is never sent twice and a cleared field stays cleared.
 */

export const MERGED_FIELDS = Object.freeze(['voiceNotes', 'whyChooseUs', 'aiNotes']);

// Large enough for every old value combined (so showing them never needs cutting, and saving them as-is is accepted):
//   voiceNotes  voice 300 + 10 tone notes x 200 + 8 personality x 60 (+ line breaks)
//   whyChooseUs 10 selling points x 300 + 10 key messages x 200
//   aiNotes     instructions 2000 + brand instructions 1000 + 30 preferred words x 50
export const MERGED_LIMITS = Object.freeze({ voiceNotes: 4000, whyChooseUs: 6000, aiNotes: 6000 });

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

/** Lines in order, blank ones and repeats (ignoring case and surrounding spaces) removed. */
export function dedupeLines(lines) {
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    for (const part of String(raw ?? '').split(/\r?\n/)) {
      const line = part.trim();
      const key = line.toLowerCase();
      if (!line || seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out;
}

/** The old values of one merged field, combined into the text the new field starts with. */
export function legacyText(field, editable) {
  const b = editable?.brand || {};
  switch (field) {
    case 'voiceNotes':
      return dedupeLines([clean(b.voice), ...(editable?.toneOfVoice?.secondary || []), ...(b.personality || [])]).join('\n');
    case 'whyChooseUs':
      return dedupeLines([...(editable?.uniqueSellingPoints || []), ...(b.keyMessages || [])]).join('\n');
    case 'aiNotes': {
      const words = dedupeLines(b.preferredWords || []);
      return dedupeLines([clean(editable?.additionalInstructions), clean(b.additionalInstructions), words.length ? `Preferred words: ${words.join(', ')}` : '']).join('\n');
    }
    default:
      return '';
  }
}

/** Whether the user has saved the new field (then the old ones are no longer read). */
export const isSaved = (editable, field) => typeof editable?.brand?.[field] === 'string';

/** What the field holds for the form and the AI: the saved value, or the old values combined. */
export function mergedText(field, editable) {
  return isSaved(editable, field) ? editable.brand[field] : legacyText(field, editable);
}

/** All three, as the API returns them: { voiceNotes: { text, saved }, ... }. */
export function mergedBrandText(editable) {
  return Object.fromEntries(MERGED_FIELDS.map((f) => [f, { text: mergedText(f, editable), saved: isSaved(editable, f) }]));
}

export default { MERGED_FIELDS, MERGED_LIMITS, dedupeLines, legacyText, isSaved, mergedText, mergedBrandText };
