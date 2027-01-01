/**
 * "Do with AI Agent". Pure helpers: the message that opens the agent conversation, and which AgentChanges of that
 * conversation belong to the weekly task.
 *
 * The message reads like the owner's own request (shown as the first chat bubble): page paths and image file names,
 * never page text read from the site (untrusted input for a model), and the limits the agent must keep: approval first,
 * only these targets, never post or publish. Changes the agent proposes for other targets stay normal agent proposals
 * (not linked) — see changeMatchesTask.
 */
import { normalizeUrlKey } from '../rules/urlKey.js';
import { fieldsOf, linkToolsOf, isWixTool, wixFieldsOf } from './fields.js';

const pathOf = (url) => { try { const u = new URL(url); return decodeURIComponent(u.pathname) || '/'; } catch { return null; } };
/** "/" reads as "the home page"; other paths as they are. */
const pageName = (url) => { const p = pathOf(url); return p === '/' || p === null ? 'the home page' : p; };
const fileName = (url) => (pathOf(url) || '').split('/').filter(Boolean).pop() || 'image';

/** The task's targets as short, human lines (never page text read from the site). */
export function targetLines(task) {
  return (task.targets || []).map((t) => {
    if (t.kind === 'page') return pageName(t.url);
    if (t.kind === 'image') return `${fileName(t.url)} (on ${pageName(t.pageUrl)})`;
    if (t.kind === 'keyword') return `“${String(t.keyword || '').slice(0, 80)}” (${pageName(t.url)})`;
    return null;
  }).filter(Boolean);
}

/** Added to a several-target handoff: one item per message, then ask (the agent's classifier reads it as one target). */
export const STEP_BY_STEP = 'Start with the first one only. Then tell me how many are left and ask me before doing the next one.';

/** A bulleted list that fits the budget, ending with "+N more" when cut. */
function bullets(lines, budget) {
  let out = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = `\n• ${lines[i]}`;
    const more = lines.length - i - 1;
    if (out.length + line.length + (more ? 14 : 0) > budget) return `${out}\n• and ${lines.length - i} more`;
    out += line;
  }
  return out;
}

/**
 * The first message of the AI Agent conversation, written the way the owner would ask: what to do, for which pages /
 * images, and the limits (approval first; only these targets; never post). No task ids, catalog ids or tool names,
 * and no character counts: the agent's own writing rules (agent/prompt/agentPrompt.js) decide lengths.
 * The conversation is linked to the task by its id on both sides (weekly_tasks.agent, agent_runs.weeklyTaskId).
 */
export function buildAgentMessage(task, { maxChars = 1000 } = {}) {
  const v = task.evidence?.values || {};
  const lines = targetLines(task);
  const n = lines.length;
  const manual = task.manualFallback === true;
  const approve = manual ? 'then tell me what to change. I will make the change myself.' : 'then propose it so I can approve it before anything changes.';
  const only = n === 1 ? 'Only change this one.' : 'Only change these.';
  let head; let tail; let list = '';
  switch (task.catalogId) {
    case 'AUTO-TITLE':
      head = `Please help me fix the page title${n === 1 ? '' : 's'} of ${n === 1 ? 'this page' : `these ${n} pages`}:`;
      tail = `Read each page and suggest a clear title, ${approve} ${only}`;
      break;
    case 'AUTO-META':
      head = `Please help me fix the meta description${n === 1 ? '' : 's'} of ${n === 1 ? 'this page' : `these ${n} pages`}:`;
      tail = `Read each page and suggest a meta description, ${approve} ${only}`;
      break;
    case 'AUTO-CTR':
      head = 'This page shows up in Google but few people click it:';
      tail = `Read the page and its Search Console data, suggest a clearer title and/or meta description, ${approve} ${only}`;
      break;
    case 'AUTO-ALT':
      head = `Please help me add alt text to ${n === 1 ? 'this image' : `these ${n} images`}:`;
      tail = `Look at each page and write a short, plain description of what each image shows, ${approve} ${only}`;
      break;
    case 'DIY-GBP-POST':
      head = 'Please draft a short Google Business Profile post for this week: 2–4 sentences about something real from my website, like a service, a recent project or a tip.';
      tail = 'Don\'t post it. I will publish it myself.';
      break;
    case 'DIY-REVIEW-REPLY':
      head = `Please help me reply to ${v.count ? `the ${v.count} review${v.count === 1 ? '' : 's'}` : 'the reviews'} that ${v.count === 1 ? 'has' : 'have'} no reply yet.`;
      tail = 'Draft a reply for each so I can check them. Don\'t post anything.';
      break;
    case 'DIY-RANK-DROP':
      head = `My page ${pageName(v.rankingUrl)} dropped for “${String(v.keyword || '').slice(0, 80)}”${Number.isInteger(v.weekAgoRank) && Number.isInteger(v.currentRank) ? ` (from #${v.weekAgoRank} to #${v.currentRank} in about a week)` : ''}.`;
      tail = 'Look at the page and its search data and tell me what to update to win it back. Don\'t change anything.';
      break;
    case 'DEV-BROKEN-LINKS':
      if (!(v.pages || []).some((p) => p.brokenLinks?.length)) {
        head = `My site audit got an error from ${n === 1 ? 'this page' : `these ${n} pages`}:`;
        tail = 'Explain the error on each page and what my developer should change. Don\'t change anything.';
        break;
      }
      head = `My site audit found broken links on ${n === 1 ? 'this page' : `these ${n} pages`}:`;
      tail = 'Explain each broken link and what my developer should change. Don\'t change anything.';
      break;
    case 'DIY-AUTHOR-PROFILE':
      head = `My site audit found ${n === 1 ? 'a post' : `${n} posts`} with no clear author name, bio or photo.`;
      tail = 'Tell me what to add to the author\'s profile and where. Don\'t invent any details about the author and don\'t change anything.';
      break;
    case 'DIY-ALT-TEXT':
      head = `My site audit found ${n === 1 ? 'this image' : `these ${n} images`} with no alt text:`;
      tail = 'Look at each page and suggest a short, plain alt text for each image. I will add it myself, so don\'t change anything.';
      break;
    case 'DIY-HEADINGS':
      head = `My site audit found heading problems (a missing or extra H1, or skipped heading levels) on ${n === 1 ? 'this page' : `these ${n} pages`}:`;
      tail = 'Read each page and tell me which headings to change and to what level. I will make the changes myself, so don\'t change anything.';
      break;
    case 'DIY-SCHEMA':
      head = `My site audit found structured data (schema) problems on ${n === 1 ? 'this page' : `these ${n} pages`}:`;
      tail = 'Explain what is missing on each page and what my developer should add. Use only real details about my business and don\'t invent any. Don\'t change anything.';
      break;
    default:
      head = task.explanation?.title || 'Please help me with this task.';
      tail = 'Don\'t change anything without my approval.';
  }
  const withList = ['AUTO-TITLE', 'AUTO-META', 'AUTO-CTR', 'AUTO-ALT', 'DEV-BROKEN-LINKS', 'DIY-ALT-TEXT', 'DIY-HEADINGS', 'DIY-SCHEMA'].includes(task.catalogId);
  // Step by step: with several targets the agent does the first one only, then asks before the next (owner decision).
  if (withList && n > 1) tail = `${tail} ${STEP_BY_STEP}`;
  if (withList) list = bullets(lines, Math.max(80, maxChars - head.length - tail.length - 4));
  return `${head}${list}${withList ? '\n\n' : ' '}${tail}`.slice(0, maxChars);
}

/** True when an AgentChange is for one of THIS task's targets and of a tool this task writes. */
export function changeMatchesTask(task, change) {
  if (!linkToolsOf(task.catalogId).includes(change.tool)) return false;
  // A Wix change belongs here only when it sets one of this task's fields (a title-only change is not a meta task's).
  if (isWixTool(change.tool) && !wixFieldsOf(change).some((f) => fieldsOf(task.catalogId)?.fields.includes(f))) return false;
  if (change.tool === 'image_alt') {
    return (task.targets || []).some((t) => t.kind === 'image' && (t.url === change.target?.url || String(t.refId) === String(change.target?.id)));
  }
  const key = normalizeUrlKey(change.target?.url);
  return !!key && (task.targets || []).some((t) => t.kind === 'page' && normalizeUrlKey(t.url) === key);
}

export default { buildAgentMessage, changeMatchesTask, targetLines };
