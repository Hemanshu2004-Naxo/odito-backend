/**
 * DRY RUN of "Upgrade creative direction" on 3 real posts (2026-12-09). Reads the posts from the database, makes ONE AI call per post
 * (the same prompt + validator as the endpoint) and PRINTS the result. It writes NO calendar item, approval, design or image.
 * The only write is the usage log row each AI call adds (llm_calls), as every real AI call does.
 * Temporary: delete scripts/tmp-dryrun when done.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import SocialContentCalendar from '../../src/modules/social_meta/model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../src/modules/social_meta/model/SocialContentCalendarItem.js';
import SocialAIStrategy from '../../src/modules/social_meta/model/SocialAIStrategy.js';
import SocialPostApproval from '../../src/modules/social_meta/model/SocialPostApproval.js';
import { buildPlanningContext, getCalendarProvider } from '../../src/modules/social_meta/service/calendar/socialContentCalendarService.js';
import { coverTextOf, slideTextsOf } from '../../src/modules/social_meta/service/calendar/postApproval.js';
import { UPGRADE_SYSTEM, UPGRADE_TOOL_NAME, upgradeToolSchema, upgradeUserPrompt, validateUpgrade } from '../../src/modules/social_meta/service/calendar/designPlanUpgrade.js';

const IDS = ['6b17f6b5e638f998bd44b9ec', '6b17f6b5e638f998bd44b9e9', '6b17f6c2e638f998bd44b9ef'];
if (process.argv[2] !== '--go') { console.log('Pass --go to make the 3 AI calls.'); process.exit(0); }

await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
const provider = getCalendarProvider();
let inTok = 0; let outTok = 0;
for (const id of IDS) {
  const item = await SocialContentCalendarItem.findById(id).lean();
  const calendar = await SocialContentCalendar.findById(item.calendar_id).lean();
  const strategyDoc = await SocialAIStrategy.findById(calendar.strategy.id).lean();
  const ctx = await buildPlanningContext(strategyDoc, String(item.project_id));
  const a = item.approvalId ? (await SocialPostApproval.findById(item.approvalId).lean())?.inputs : null;
  const words = {
    format: item.format,
    headline: a ? a.coverText : coverTextOf(item),
    slideTexts: a ? [...(a.slideTexts || [])] : (item.format === 'carousel' ? slideTextsOf(item) : []),
    cta: a ? (a.ctaText || item.primaryCta || '') : (item.primaryCta || ''),
    topic: item.topic || '', brief: item.contentBrief || '', caption: item.caption || '', creativeDirection: item.creativeDirection || '',
  };
  const brandStyle = [ctx.snapshotData?.brandKit?.visualStyle, ctx.snapshotData?.brandKit?.imageStyle, ctx.snapshotData?.visualStyle].filter((x) => typeof x === 'string' && x.trim()).join('; ');
  const out = await provider.generateCalendarPlan({ system: UPGRADE_SYSTEM, user: upgradeUserPrompt({ words, facts: ctx.allowedFactsText, brandStyle }), schema: upgradeToolSchema(), toolName: UPGRADE_TOOL_NAME, toolDescription: 'Emit the design plan of this one post. Call this exactly once.' });
  inTok += out.usage?.inputTokens || 0; outTok += out.usage?.outputTokens || 0;
  const r = validateUpgrade(out.parsed, words, { facts: ctx.allowedFactsText, prohibitedPhrases: ctx.prohibitedPhrases, allowFlat: ctx.allowFlat === true });
  console.log(JSON.stringify({
    id, format: item.format, approved: !!item.approvalId, topic: item.topic, headline: words.headline, slides: words.slideTexts,
    oldDirection: item.creativeDirection, newDirection: r.creativeDirection, plan: r.plan, adjusted: r.adjusted,
  }, null, 2));
}
const cost = (inTok * 0.1 + outTok * 0.5) / 1e6;
console.log(`TOKENS in=${inTok} out=${outTok} cost~$${cost.toFixed(4)}`);
await mongoose.disconnect();
