import { normalizeForMatching } from '../../shared/services/brandMatchingService.js';

/**
 * The sentences of a Google AI Overview, ready to look for business names in. Pure.
 *
 * The provider's plain text drops a name that Google shows as a link: "- WOWinfotech[WOWinfotech](https://...) – Based in Nashik" arrives
 * as "– Based in Nashik". The markdown of the same answer still has it, so when a line of the markdown is not in the text, the markdown is
 * read instead, without its link targets and source tags. Source tags ("WebFX +6") are citations, never a mention, in either form.
 */

const TAG_IN_MARKDOWN = /\u2060[^\n\u2060[\]]{0,80}(?=\[\[\d+\]\])/g; // U+2060 is how the provider marks the tag
const TAG_IN_TEXT = /\u2060[^\n\u2060]{0,80}?\s\+\d+(?!\d)/g;
const SITE_ONLY = /^\s*(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?\s*$/i;
const compact = (v) => normalizeForMatching(v).replace(/ /g, '');

function plainMarkdown(markdown) {
  return markdown
    .replace(TAG_IN_MARKDOWN, ' ')
    .replace(/\[\[\d+\]\]\((?:[^()\s]|\([^()\s]*\))+\)/g, ' ')
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ')
    .replace(/([^\n[\]]*)\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))+\)/g, (m, before, label) => {
      if (SITE_ONLY.test(label)) return `${before} `;
      return before.trimEnd().endsWith(label.trim()) ? before : `${before}${label}`; // "Name[Name](url)" is one name
    })
    .replace(/\*\*|`/g, '');
}

/** Does the text miss the start of a line (or table row) that the markdown has? Headings are never part of the text. */
function textMissesLine(text, plain) {
  const have = compact(text);
  return plain.split('\n').some((line) => {
    if (/^\s*#/.test(line)) return false;
    const start = compact(line.replace(/^[\s>|*+-]+|^\s*\d+[.)]\s+/g, '').split('|')[0].slice(0, 24));
    return start.length >= 3 && !have.includes(start);
  });
}

export function answerProse({ text, markdown } = {}) {
  const plain = markdown ? plainMarkdown(markdown) : '';
  if (!text) return plain;
  return plain && textMissesLine(text, plain) ? plain : text.replace(TAG_IN_TEXT, ' ');
}

export default { answerProse };
