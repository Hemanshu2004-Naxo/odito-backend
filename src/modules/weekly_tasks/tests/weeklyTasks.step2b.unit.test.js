import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { guardExplanation, guardOrdering, allowedFor, numbersIn, pathsIn } from '../llm/explanationGuard.js';
import { explainTasks, rankBorderline, factsFor } from '../llm/weeklyLlmService.js';
import { parseJsonReply } from '../llm/weeklyLlm.js';
import { slotFor, weekPeriod } from '../service/week.js';
import { selectCandidates } from '../service/selector.js';
import { weekRangeText } from '../service/weekText.js';
import { weeklyConfig } from '../config.js';

// Claude is NEVER called here: every test uses a fake llm object.
const config = weeklyConfig({});
const fakeLlm = (reply, { available = true } = {}) => {
  const calls = [];
  return { calls, isAvailable: async () => available, call: async (args) => { calls.push(args); return typeof reply === 'function' ? reply(args) : { text: reply, inputTokens: 100, outputTokens: 50 }; } };
};

const TASK = {
  _id: 'T1', catalogId: 'AUTO-TITLE', type: 'auto', manualFallback: false,
  evidence: { values: { pages: [{ url: 'https://shop.example/blog/eye-care', issueCode: 'title_too_long', currentLength: 72, currentTitle: 'SITE TEXT never sent' }], linkedKeywords: [{ keyword: 'eye care tips', rank: 14 }] } },
  explanation: { title: 'Fix the page title of /blog/eye-care', why: 'This page has a title longer than Google shows (72 characters now). A clear title of 30–60 characters is what people see.', steps: ['Check the title.', 'Press Preview.', 'Press Approve & apply.'] },
};

describe('facts sent to Claude', () => {
  test('numbers, paths and own keywords only — never page text', () => {
    const f = factsFor(TASK);
    assert.deepEqual(f.pagePaths, ['/blog/eye-care']);
    assert.deepEqual(f.keywords, ['eye care tips']);
    assert.ok(!JSON.stringify(f).includes('SITE TEXT'));
  });
});

describe('explanation guard', () => {
  const facts = factsFor(TASK);
  const template = TASK.explanation;
  const good = { title: 'Shorten the title of /blog/eye-care', why: 'Google cuts this title off at 72 characters, so searchers for “eye care tips” miss the point.', steps: ['Write a title of 30–60 characters.', 'Preview it.', 'Approve and apply.'] };
  test('accepts text that only uses known numbers, paths and keywords', () => {
    const g = guardExplanation(good, { facts, template });
    assert.equal(g.ok, true, JSON.stringify(g.reasons));
  });
  test('rejects invented numbers, paths, quotes, links, promises and bad shapes', () => {
    const r = (patch) => guardExplanation({ ...good, ...patch }, { facts, template });
    assert.match(r({ why: 'This could bring 340 more visits.' }).reasons.join(), /UNKNOWN_NUMBER:340/);
    assert.match(r({ why: 'Also fix /pricing while you are there.' }).reasons.join(), /UNKNOWN_PATH/);
    assert.match(r({ why: 'People search “best eye doctor”.' }).reasons.join(), /UNKNOWN_QUOTE/);
    assert.match(r({ why: 'See https://evil.example for help.' }).reasons.join(), /MARKUP_OR_URL/);
    assert.match(r({ why: 'This will rank you higher, guaranteed.' }).reasons.join(), /PROMISE/);
    assert.match(r({ steps: ['Only one step.'] }).reasons.join(), /STEPS_SHAPE/);
    assert.match(r({ title: 'x'.repeat(91) }).reasons.join(), /TITLE_LENGTH/);
    assert.equal(guardExplanation(null, { facts, template }).ok, false);
  });
  test('ratios in facts may be written as percentages', () => {
    const a = allowedFor({ ctr: 0.0123, expectedCtr: 0.1 }, {});
    assert.ok(a.numbers.has('1.2') && a.numbers.has('10'));
    assert.deepEqual(numbersIn('1,5 and 20%'), ['1.5', '20']);
    assert.deepEqual(pathsIn('Open /blog/eye-care.'), ['/blog/eye-care']);
  });
  test('ordering must be an exact permutation', () => {
    assert.equal(guardOrdering(['b', 'a'], ['a', 'b']), true);
    assert.equal(guardOrdering(['a', 'a'], ['a', 'b']), false);
    assert.equal(guardOrdering(['a', 'c'], ['a', 'b']), false);
    assert.equal(guardOrdering(['a'], ['a', 'b']), false);
  });
  test('JSON replies with fences are parsed', () => {
    assert.deepEqual(parseJsonReply('```json\n{"a":1}\n```'), { a: 1 });
    assert.equal(parseJsonReply('no json'), null);
  });
});

describe('explainTasks with a fake model', () => {
  const ok = JSON.stringify({ tasks: [{ id: 'T1', title: 'Shorten the title of /blog/eye-care', why: 'Google cuts it off at 72 characters.', steps: ['Write 30–60 characters.', 'Preview.', 'Apply.'] }] });
  test('valid text is used, keeps the (1 of 2) label, and no site text is sent', async () => {
    const llm = fakeLlm(ok);
    const r = await explainTasks([{ ...TASK, batch: { index: 1, of: 2 } }], { llm, config, business: { name: 'Shop' } });
    const e = r.explanations.get('T1');
    assert.equal(e.source, 'llm');
    assert.equal(e.title, 'Shorten the title of /blog/eye-care (1 of 2)');
    assert.equal(r.usage.calls, 1);
    assert.equal(r.usage.fallbacks, 0);
    assert.ok(!llm.calls[0].user.includes('SITE TEXT'));
  });
  test('invented numbers -> fallback (template stays); provider error -> fallback; LLM off -> no call', async () => {
    const bad = JSON.stringify({ tasks: [{ id: 'T1', title: 'Fix it', why: 'You will get 500 more visits.', steps: ['a step', 'b step'] }] });
    let r = await explainTasks([TASK], { llm: fakeLlm(bad), config });
    assert.equal(r.explanations.size, 0);
    assert.equal(r.usage.fallbacks, 1);
    r = await explainTasks([TASK], { llm: fakeLlm(() => ({ error: 'CLAUDE_HTTP_529', inputTokens: 0, outputTokens: 0 })), config });
    assert.equal(r.explanations.size, 0);
    const off = fakeLlm(ok);
    r = await explainTasks([TASK], { llm: off, config: weeklyConfig({ WEEKLY_TASKS_LLM_ENABLED: 'false' }) });
    assert.equal(off.calls.length, 0);
    const unavailable = fakeLlm(ok, { available: false });
    await explainTasks([TASK], { llm: unavailable, config });
    assert.equal(unavailable.calls.length, 0);
  });
  test('over the token budget -> no call', async () => {
    const llm = fakeLlm(ok);
    const r = await explainTasks([TASK], { llm, config, budgetTokens: 10 });
    assert.equal(r.skipped, 'OVER_BUDGET');
    assert.equal(llm.calls.length, 0);
  });
});

describe('borderline ordering', () => {
  const c = (id, total, key) => ({ id, catalogId: 'AUTO-TITLE', type: 'auto', dedupeKey: key, targets: [], evidence: { values: {} }, score: { total, impact: 3, effort: 1, borderline: true, llmRank: null } });
  test('a valid permutation is returned; anything else keeps the deterministic order', async () => {
    const list = [c('c0', 10, 'a'), c('c1', 10, 'b')];
    assert.deepEqual((await rankBorderline(list, { llm: fakeLlm('{"order":["c1","c0"]}'), config })).order, ['c1', 'c0']);
    assert.equal((await rankBorderline(list, { llm: fakeLlm('{"order":["c1","c9"]}'), config })).order, null);
    assert.equal((await rankBorderline([list[0]], { llm: fakeLlm('{}'), config })).order, null);
  });
  test('the selector follows llmRank only inside the borderline group', () => {
    const mk = (key, total, borderline, llmRank, cat) => ({ catalogId: cat, type: 'auto', dedupeKey: key, targets: [], score: { total, borderline, llmRank } });
    const list = [mk('top', 30, false, null, 'A'), mk('x', 10, true, 1, 'B'), mk('y', 10, true, 0, 'C'), mk('low', 2, false, null, 'D')];
    // Without llmRank the tie is broken by dedupeKey ('x' first); with llmRank y=0, x=1 Claude's pick 'y' wins the slot.
    assert.deepEqual(selectCandidates(list, { maxTasks: 2, perCatalog: 1 }).map((p) => p.dedupeKey).sort(), ['top', 'y']);
    const plain = list.map((x) => ({ ...x, score: { ...x.score, llmRank: null } }));
    assert.deepEqual(selectCandidates(plain, { maxTasks: 2, perCatalog: 1 }).map((p) => p.dedupeKey).sort(), ['top', 'x']);
  });
});

describe('schedule helpers', () => {
  test('slot = configured local day/time inside the local week', () => {
    const p = weekPeriod(new Date('2026-11-30T10:00:00Z'), 'Asia/Kolkata');
    assert.equal(slotFor(p, 'Asia/Kolkata', 1, '07:00').toISOString(), '2026-11-30T01:30:00.000Z');
    assert.equal(slotFor(p, 'Asia/Kolkata', 3, '18:30').toISOString(), '2026-12-02T13:00:00.000Z');
    const ny = weekPeriod(new Date('2026-11-04T12:00:00Z'), 'America/New_York'); // DST ended Nov 1
    assert.equal(slotFor(ny, 'America/New_York', 1, '07:00').toISOString(), '2026-11-02T12:00:00.000Z');
    assert.equal(weekRangeText(p.periodStart, p.periodEnd, 'Asia/Kolkata'), '30 Nov – 6 Dec');
  });
  test('scheduler and LLM defaults: scheduler OFF unless "true"; LLM on unless "false"', () => {
    assert.equal(weeklyConfig({}).scheduler.enabled, false);
    assert.equal(weeklyConfig({ WEEKLY_TASKS_SCHEDULER_ENABLED: 'true' }).scheduler.enabled, true);
    assert.equal(weeklyConfig({}).llm.enabled, true);
    assert.equal(weeklyConfig({}).rankRescan.maxKeywords, 50);
    assert.equal(weeklyConfig({ CORS_ORIGIN: 'http://localhost:3000/, http://x' }).email.appUrl, 'http://localhost:3000');
  });
});
