/**
 * Rule registry. Each rule is pure: (context) -> { candidates, notes }. Adding a task type = a file here + its
 * explanation template + its verification; the generator does not change.
 */
import { autoTitleRule } from './autoTitle.js';
import { autoMetaRule } from './autoMeta.js';
import { autoAltRule } from './autoAlt.js';
import { autoCtrRule } from './autoCtr.js';
import { diyGbpPostRule } from './diyGbpPost.js';
import { diyReviewReplyRule } from './diyReviewReply.js';
import { diyRankDropRule } from './diyRankDrop.js';
import { devBrokenLinksRule } from './devBrokenLinks.js';
import { diyAuthorProfileRule } from './diyAuthorProfile.js';
import { diyAltTextRule } from './diyAltText.js';
import { diyHeadingsRule } from './diyHeadings.js';
import { diySchemaRule } from './diySchema.js';

export const RULES = Object.freeze([
  Object.freeze({ id: 'AUTO-TITLE', run: autoTitleRule }),
  Object.freeze({ id: 'AUTO-META', run: autoMetaRule }),
  Object.freeze({ id: 'AUTO-ALT', run: autoAltRule }),
  Object.freeze({ id: 'AUTO-CTR', run: autoCtrRule }),
  Object.freeze({ id: 'DIY-GBP-POST', run: diyGbpPostRule }),
  Object.freeze({ id: 'DIY-REVIEW-REPLY', run: diyReviewReplyRule }),
  Object.freeze({ id: 'DIY-RANK-DROP', run: diyRankDropRule }),
  Object.freeze({ id: 'DEV-BROKEN-LINKS', run: devBrokenLinksRule }),
  Object.freeze({ id: 'DIY-AUTHOR-PROFILE', run: diyAuthorProfileRule }),
  Object.freeze({ id: 'DIY-ALT-TEXT', run: diyAltTextRule }),
  Object.freeze({ id: 'DIY-HEADINGS', run: diyHeadingsRule }),
  Object.freeze({ id: 'DIY-SCHEMA', run: diySchemaRule }),
]);

/** Runs every rule; a rule that throws is reported as a note and never stops the others. */
export function runRules(ctx, rules = RULES) {
  const candidates = [];
  const notes = [];
  for (const rule of rules) {
    try {
      const out = rule.run(ctx) || {};
      candidates.push(...(out.candidates || []));
      for (const n of out.notes || []) if (!notes.some((x) => x.code === n.code)) notes.push(n);
    } catch (error) {
      notes.push({ code: `RULE_FAILED_${rule.id}`, text: `Not checked: ${rule.id} could not run this week.` });
      ctx?.log?.warn?.('weekly_rule_failed', { rule: rule.id, name: error?.name, code: error?.code });
    }
  }
  return { candidates, notes };
}

export default { RULES, runRules };
