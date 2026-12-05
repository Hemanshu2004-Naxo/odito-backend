import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { canTransition, assertTransition, statusFromChanges, WeeklyTaskError } from '../model/weeklyTaskStatus.js';
import { weekKeyFor, weekPeriod, resolveTimezone, ageDays } from '../service/week.js';
import { suggestTitle, titleProblems, trimBrandSuffix, relatesToPage } from '../rules/titleSuggestion.js';
import { autoTitleRule, PAGES_PER_TASK, isPageUrl } from '../rules/autoTitle.js';
import { diyGbpPostRule } from '../rules/diyGbpPost.js';
import { runRules } from '../rules/index.js';
import { normalizeUrlKey } from '../rules/urlKey.js';
import { scoreCandidate, selectCandidates, freshnessFactor } from '../service/selector.js';
import { templateExplanation } from '../service/explanations.js';
import { parsePythonTime } from '../service/contextLoader.js';

const NOW = new Date('2026-11-30T10:00:00Z');

describe('status machine', () => {
  test('auto path suggested -> approved -> applied -> verified -> done', () => {
    assert.ok(canTransition('auto', 'suggested', 'approved'));
    assert.ok(canTransition('auto', 'approved', 'applied'));
    assert.ok(canTransition('auto', 'applied', 'verified'));
    assert.ok(canTransition('auto', 'verified', 'done'));
    assert.ok(canTransition('auto', 'applied', 'rolled_back'));
  });
  test('diy path never uses approved/applied; auto never uses in_progress', () => {
    assert.ok(canTransition('diy', 'suggested', 'in_progress'));
    assert.ok(canTransition('diy', 'in_progress', 'verified'));
    assert.equal(canTransition('diy', 'suggested', 'approved'), false);
    assert.equal(canTransition('auto', 'suggested', 'in_progress'), false);
  });
  test('terminal states and skipped jumps are refused', () => {
    assert.equal(canTransition('auto', 'done', 'suggested'), false);
    assert.equal(canTransition('auto', 'suggested', 'applied'), false);
    assert.throws(() => assertTransition('diy', 'skipped', 'suggested'), (e) => e instanceof WeeklyTaskError && e.code === 'INVALID_TRANSITION' && e.statusCode === 409);
  });
  test('statusFromChanges mirrors the write ledger', () => {
    assert.equal(statusFromChanges([]), null);
    assert.equal(statusFromChanges([{ status: 'proposed' }]), null);
    assert.equal(statusFromChanges([{ status: 'approved' }, { status: 'proposed' }]), 'approved');
    assert.equal(statusFromChanges([{ status: 'verified' }, { status: 'approved' }]), 'applied');
    assert.equal(statusFromChanges([{ status: 'apply_uncertain' }]), 'applied');
    assert.equal(statusFromChanges([{ status: 'failed' }]), 'failed');
    assert.equal(statusFromChanges([{ status: 'rolled_back' }, { status: 'rolled_back' }]), 'rolled_back');
    assert.equal(statusFromChanges([{ status: 'rolled_back' }, { status: 'executed' }]), 'applied');
    assert.equal(statusFromChanges([{ status: 'expired' }, { status: 'rejected' }]), null);
  });
});

describe('weeks and timezones', () => {
  test('ISO week keys, including the year boundary', () => {
    assert.equal(weekKeyFor(new Date('2026-11-30T10:00:00Z'), 'UTC'), '2026-W49');
    assert.equal(weekKeyFor(new Date('2027-01-01T12:00:00Z'), 'UTC'), '2026-W53');
    assert.equal(weekKeyFor(new Date('2026-01-01T12:00:00Z'), 'UTC'), '2026-W01');
  });
  test('the local date decides the week (Sunday 20:00 UTC is Monday in Kolkata)', () => {
    const sundayUtc = new Date('2026-11-29T20:00:00Z');
    assert.equal(weekKeyFor(sundayUtc, 'UTC'), '2026-W48');
    assert.equal(weekKeyFor(sundayUtc, 'Asia/Kolkata'), '2026-W49');
  });
  test('period is local Monday 00:00 to next Monday 00:00 as UTC instants', () => {
    const p = weekPeriod(NOW, 'Asia/Kolkata');
    assert.equal(p.periodStart.toISOString(), '2026-11-29T18:30:00.000Z');
    assert.equal(p.periodEnd.toISOString(), '2026-12-06T18:30:00.000Z');
    const ny = weekPeriod(new Date('2026-03-10T12:00:00Z'), 'America/New_York'); // week after the DST change (Mar 8)
    assert.equal(ny.periodStart.toISOString(), '2026-03-09T04:00:00.000Z');
  });
  test('timezone resolution: project -> owner -> env -> UTC, invalid names skipped', () => {
    assert.equal(resolveTimezone({ projectTimezone: 'Europe/Berlin', ownerTimezone: 'Asia/Kolkata' }), 'Europe/Berlin');
    assert.equal(resolveTimezone({ ownerTimezone: 'Not/AZone', envDefault: 'Asia/Kolkata' }), 'Asia/Kolkata');
    assert.equal(resolveTimezone({}), 'UTC');
  });
  test('ageDays and python timestamps (naive = UTC)', () => {
    assert.equal(ageDays(new Date('2026-11-29T10:00:00Z'), NOW), 1);
    assert.equal(ageDays(null, NOW), null);
    assert.equal(parsePythonTime('2026-10-16T13:10:57.800293').toISOString(), '2026-10-16T13:10:57.800Z');
    assert.equal(parsePythonTime('2026-10-16T13:10:57+05:30').toISOString(), '2026-10-16T07:40:57.000Z');
  });
});

describe('title suggestions (never invented)', () => {
  const url = 'https://www.example.com/blog/the-ultimate-guide-to-aeo-geo-in-2026';
  test('a brand suffix is trimmed for too-long titles when the rest fits 30–60', () => {
    assert.equal(trimBrandSuffix('The Ultimate Guide to AEO & GEO in 2026 - Sapphire Digital Agency'), 'The Ultimate Guide to AEO & GEO in 2026');
    assert.deepEqual(suggestTitle({ issueCode: 'title_too_long', current: 'The Ultimate Guide to AEO & GEO in 2026 - Sapphire Digital Agency', pageUrl: url }), { value: 'The Ultimate Guide to AEO & GEO in 2026', source: 'trimmed' });
  });
  test('no suggestion when the trimmed title is still too long, or for other issue codes', () => {
    assert.equal(suggestTitle({ issueCode: 'title_too_long', current: 'From Clicks to Conversions: Performance Marketing Strategies That Actually Work in 2026 - Agency', pageUrl: url }), null);
    assert.equal(suggestTitle({ issueCode: 'title_too_short', current: 'Home', pageUrl: url }), null);
  });
  test('a stored recommendation is used only if valid and about this page', () => {
    assert.equal(suggestTitle({ issueCode: 'title_too_short', current: 'Guide', pageUrl: url, recommended: 'New SEO Title' }), null);
    const rec = 'Ultimate Guide to AEO and GEO for Businesses in 2026';
    assert.deepEqual(suggestTitle({ issueCode: 'title_too_short', current: 'Guide', pageUrl: url, recommended: rec }), { value: rec, source: 'recommendation' });
    assert.equal(relatesToPage('Completely Unrelated Words Here', { current: 'Guide', pageUrl: url }), false);
  });
  test('weekly bounds and plain text', () => {
    assert.deepEqual(titleProblems('Short'), ['TOO_SHORT']);
    assert.ok(titleProblems('<b>Bold title that is long enough to pass</b>').includes('NOT_PLAIN_TEXT'));
    assert.ok(titleProblems('x'.repeat(61)).includes('TOO_LONG'));
    assert.ok(titleProblems('Same title that is long enough here', { current: 'same title that is long enough here' }).includes('SAME_AS_CURRENT'));
    assert.deepEqual(titleProblems('A good title that is between thirty and sixty'), []);
  });
});

function ctxBase(over = {}) {
  const pages = new Map();
  const titleIssues = [];
  for (let i = 1; i <= 7; i += 1) {
    const u = `https://www.example.com/blog/post-${i}`;
    pages.set(normalizeUrlKey(u), { url: u, title: `Post ${i} title that is far too long for Google - Example Agency`, scrapedAt: NOW, statusCode: 200, noindex: false });
    titleIssues.push({ issueCode: 'title_too_long', pageUrl: u, severity: i === 3 ? 'high' : 'medium', detectedTitle: `Post number ${i} complete guide to things - Example Agency` });
  }
  return {
    now: NOW, homeKey: normalizeUrlKey('https://www.example.com/'),
    crawl: { at: new Date('2026-11-28T00:00:00Z'), ageDays: 2.4, used: true },
    titleIssues, pages, recommendedTitles: new Map(), openTitleChangeUrls: new Set(), trackedKeywordPages: new Map(),
    wordpress: { connected: true, connectionId: 'c1' },
    gbp: { connected: true, locationId: 'L1', lastLivePostAt: new Date('2026-11-01T00:00:00Z'), livePostCount: 4 },
    gbpPostsFresh: { at: new Date('2026-11-29T00:00:00Z'), ageDays: 1.4, used: true },
    ...over,
  };
}

describe('AUTO-TITLE rule', () => {
  test('batches pages into tasks of at most 10, best first, with evidence and suggestions', () => {
    assert.equal(PAGES_PER_TASK, 10);
    const { candidates } = autoTitleRule(ctxBase());
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].targets.length, 7);
    assert.equal(candidates[0].targets[0].url, 'https://www.example.com/blog/post-3'); // high severity first
    assert.equal(candidates[0].type, 'auto');
    assert.equal(candidates[0].evidence.values.pages.length, 7);
    assert.equal(candidates[0].suggestions['https://www.example.com/blog/post-3'].value, 'Post number 3 complete guide to things');
    assert.match(candidates[0].dedupeKey, /^AUTO-TITLE:/);
  });
  test('stale crawl -> no candidates and an honest note', () => {
    const out = autoTitleRule(ctxBase({ crawl: { at: new Date('2026-10-16T00:00:00Z'), ageDays: 45, used: false } }));
    assert.equal(out.candidates.length, 0);
    assert.match(out.notes[0].text, /45 days old/);
  });
  test('skips non-2xx, noindex, uncrawled and already-covered pages', () => {
    const ctx = ctxBase();
    const keys = [...ctx.pages.keys()];
    ctx.pages.get(keys[0]).statusCode = 404;
    ctx.pages.get(keys[1]).noindex = true;
    ctx.pages.delete(keys[2]);
    ctx.openTitleChangeUrls.add(keys[3]);
    const urls = autoTitleRule(ctx).candidates.flatMap((c) => c.targets.map((t) => normalizeUrlKey(t.url)));
    assert.equal(urls.length, 3);
    for (const k of keys.slice(0, 4)) assert.ok(!urls.includes(k));
  });
  test('files recorded as pages (e.g. an uploaded .jpg) are never title targets', () => {
    assert.equal(isPageUrl('https://krishnaeyecentre.com/wp-content/uploads/2015/09/13.jpg'), false);
    assert.equal(isPageUrl('https://x.example/about'), true);
    assert.equal(isPageUrl('https://x.example/page.html'), true);
    assert.equal(isPageUrl('https://x.example/v1.2/about'), true);
    const ctx = ctxBase();
    const img = 'https://www.example.com/wp-content/uploads/2015/09/13.jpg';
    ctx.pages.set(normalizeUrlKey(img), { url: img, title: 'x', scrapedAt: NOW, statusCode: 200, noindex: false });
    ctx.titleIssues.unshift({ issueCode: 'title_missing', pageUrl: img, severity: 'critical' });
    const urls = autoTitleRule(ctx).candidates.flatMap((c) => c.targets.map((t) => t.url));
    assert.ok(!urls.includes(img));
  });
  test('without WordPress the task is a manual fallback, home page and tracked keywords raise impact', () => {
    const ctx = ctxBase({ wordpress: { connected: false, connectionId: null } });
    ctx.trackedKeywordPages.set(normalizeUrlKey('https://www.example.com/blog/post-7'), [{ keyword: 'post seven', rank: 14 }]);
    const { candidates } = autoTitleRule(ctx);
    assert.ok(candidates.every((c) => c.manualFallback));
    assert.equal(candidates[0].targets[0].url, 'https://www.example.com/blog/post-7');
    assert.equal(candidates[0].impact, 4);
    assert.deepEqual(candidates[0].evidence.values.linkedKeywords, [{ keyword: 'post seven', rank: 14 }]);
  });
});

describe('DIY-GBP-POST rule', () => {
  test('fires when no LIVE post in 7 days and the data is fresh', () => {
    const { candidates } = diyGbpPostRule(ctxBase());
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].evidence.values.daysSinceLastPost, 29);
    assert.equal(candidates[0].type, 'diy');
  });
  test('does not fire after a recent post, or without a connection', () => {
    assert.equal(diyGbpPostRule(ctxBase({ gbp: { connected: true, locationId: 'L1', lastLivePostAt: new Date('2026-11-27T00:00:00Z') } })).candidates.length, 0);
    assert.equal(diyGbpPostRule(ctxBase({ gbp: { connected: false } })).candidates.length, 0);
  });
  test('stale sync -> "not checked" note, never a claim', () => {
    const out = diyGbpPostRule(ctxBase({ gbpPostsFresh: { at: new Date('2026-10-13T00:00:00Z'), ageDays: 48, used: false } }));
    assert.equal(out.candidates.length, 0);
    assert.match(out.notes[0].text, /48 days ago/);
  });
});

describe('scoring and selection', () => {
  test('freshness bands', () => {
    assert.equal(freshnessFactor(1, 14), 1);
    assert.equal(freshnessFactor(10, 14), 0.8);
    assert.equal(freshnessFactor(13, 14), 0.5);
  });
  test('score = impact x ease x freshness', () => {
    const s = scoreCandidate({ impact: 3, effort: 1, freshnessSource: 'crawl' }, { crawl: { ageDays: 2 } }, { crawl: 14 });
    assert.deepEqual([s.impact, s.ease, s.freshness, s.total], [3, 5, 1, 15]);
  });
  test('mix: the best diy is kept even when autos score higher; ≤2 per catalog; deterministic', () => {
    const c = (catalogId, type, total, key, pages = []) => ({ catalogId, type, dedupeKey: key, targets: pages.map((url) => ({ kind: 'page', url })), score: { total, borderline: false } });
    const list = [c('AUTO-TITLE', 'auto', 20, 'a1', ['u1']), c('AUTO-TITLE', 'auto', 19, 'a2', ['u2']), c('AUTO-TITLE', 'auto', 18, 'a3', ['u3']), c('DIY-GBP-POST', 'diy', 6, 'd1')];
    const picked = selectCandidates(list, { maxTasks: 3 });
    assert.deepEqual(picked.map((x) => x.dedupeKey), ['a1', 'a2', 'd1']);
    assert.deepEqual(selectCandidates([...list].reverse(), { maxTasks: 3 }).map((x) => x.dedupeKey), ['a1', 'a2', 'd1']);
  });
  test('dev tasks are off by default', () => {
    const picked = selectCandidates([{ catalogId: 'DEV-X', type: 'dev', dedupeKey: 'x', targets: [], score: { total: 50 } }], {});
    assert.equal(picked.length, 0);
  });
  test('end to end on a fake context: rules -> score -> select -> explanations', () => {
    const ctx = ctxBase();
    const { candidates } = runRules(ctx);
    for (const x of candidates) x.score = scoreCandidate(x, { crawl: ctx.crawl, gbpPosts: ctx.gbpPostsFresh }, { crawl: 14, gbpPosts: 3 });
    const picked = selectCandidates(candidates, { maxTasks: 7 });
    assert.deepEqual(picked.map((x) => x.catalogId), ['AUTO-TITLE', 'DIY-GBP-POST']);
    const ex = templateExplanation({ ...picked[0], evidence: picked[0].evidence });
    assert.match(ex.title, /7 pages/);
    assert.equal(ex.source, 'template');
    const gbp = templateExplanation(picked[1]);
    assert.match(gbp.why, /29 days ago/);
  });
  test('a rule that throws becomes a note, others still run', () => {
    const out = runRules({}, [{ id: 'BROKEN', run: () => { throw new Error('x'); } }, { id: 'OK', run: () => ({ candidates: [{ a: 1 }], notes: [] }) }]);
    assert.equal(out.candidates.length, 1);
    assert.match(out.notes[0].code, /^RULE_FAILED/);
  });
});

describe('dev freshness flag', () => {
  test('off by default; on only with WEEKLY_TASKS_DEV_FRESHNESS=true outside production', async () => {
    const { weeklyConfig } = await import('../config.js');
    assert.equal(weeklyConfig({}).freshness.crawlDays, 14);
    assert.equal(weeklyConfig({}).devFreshness, false);
    assert.equal(weeklyConfig({ WEEKLY_TASKS_DEV_FRESHNESS: 'true' }).freshness.crawlDays, 60);
    assert.equal(weeklyConfig({ WEEKLY_TASKS_DEV_FRESHNESS: 'true', NODE_ENV: 'production' }).freshness.crawlDays, 14);
    assert.equal(weeklyConfig({ WEEKLY_TASKS_DEV_FRESHNESS: '1' }).devFreshness, false);
  });
});
