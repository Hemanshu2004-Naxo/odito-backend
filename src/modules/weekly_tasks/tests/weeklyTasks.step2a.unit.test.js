import { verifyBrokenLinks } from '../service/verifier.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { autoMetaRule, suggestMeta } from '../rules/autoMeta.js';
import { autoAltRule, eligibleImage } from '../rules/autoAlt.js';
import { autoCtrRule, expectedCtr } from '../rules/autoCtr.js';
import { diyReviewReplyRule } from '../rules/diyReviewReply.js';
import { diyRankDropRule } from '../rules/diyRankDrop.js';
import { devBrokenLinksRule } from '../rules/devBrokenLinks.js';
import { autoTitleRule } from '../rules/autoTitle.js';
import { normalizeUrlKey } from '../rules/urlKey.js';
import { selectCandidates, scoreCandidate } from '../service/selector.js';
import { templateExplanation } from '../service/explanations.js';
import { targetKey, withoutTargets } from '../service/generator.js';
import { valueKey, metaProblems, altProblems, fieldsOf, toolsOf } from '../service/fields.js';
import { buildAgentMessage, changeMatchesTask } from '../service/agentHandoff.js';
import { canTransition } from '../model/weeklyTaskStatus.js';

const NOW = new Date('2026-11-30T10:00:00Z');
const HOST = 'https://www.shop.example';
const page = (p) => `${HOST}${p}`;

function ctx(over = {}) {
  const pages = new Map();
  for (const p of ['/a', '/b', '/c', '/d']) pages.set(normalizeUrlKey(page(p)), { url: page(p), title: `Title of ${p} page here`, metaDescription: 'Short', scrapedAt: NOW, statusCode: 200, noindex: false });
  return {
    now: NOW, config: { freshness: { ranksDays: 8 } },
    project: { mainUrl: `${HOST}/` }, homeKey: normalizeUrlKey(`${HOST}/`),
    crawl: { at: NOW, ageDays: 1, used: true }, pages,
    titleIssues: [], metaIssues: [], altIssues: [], brokenLinkIssues: [],
    recommendedTitles: new Map(), recommendedMetas: new Map(),
    openTitleChangeUrls: new Set(), openMetaChangeUrls: new Set(), openAltChangeSrcs: new Set(),
    trackedKeywordPages: new Map(), rankings: { keywords: [] },
    wordpress: { connected: true },
    gbp: { connected: false }, reviewsFresh: { used: false }, unrepliedReviews: [],
    searchConsole: { connected: false }, scFresh: { used: false },
    ...over,
  };
}

describe('fields', () => {
  test('value keys: single-field tasks use the url, CTR uses field:url', () => {
    assert.equal(valueKey('AUTO-META', 'meta_description', { url: page('/a') }), page('/a'));
    assert.equal(valueKey('AUTO-CTR', 'title', { url: page('/a') }), `title:${page('/a')}`);
    assert.deepEqual(toolsOf('AUTO-CTR'), ['meta_title', 'meta_description']);
    assert.equal(fieldsOf('AUTO-CTR').optional, true);
    assert.equal(fieldsOf('DIY-GBP-POST'), null);
  });
  test('meta and alt bounds', () => {
    assert.deepEqual(metaProblems('x'.repeat(69)), ['TOO_SHORT']);
    assert.deepEqual(metaProblems('A clear description of what this page offers to visitors who arrive here from Google.'), []);
    assert.deepEqual(altProblems(''), ['EMPTY']);
    assert.deepEqual(altProblems('A dentist checking a child\'s teeth'), []);
  });
});

describe('AUTO-META', () => {
  test('one task for the pages, suggestion only from a valid page-specific recommendation', () => {
    const c = ctx({ metaIssues: [{ issueCode: 'meta_description_too_short', pageUrl: page('/a'), severity: 'medium', detectedMeta: 'Short' }, { issueCode: 'meta_description_missing', pageUrl: page('/b'), severity: 'high', detectedMeta: null }] });
    c.recommendedMetas.set(normalizeUrlKey(page('/a')), 'A short and clear explanation of page a for visitors who want to know more today.');
    const out = autoMetaRule(c).candidates;
    assert.equal(out.length, 1);
    assert.equal(out[0].catalogId, 'AUTO-META');
    assert.equal(out[0].targets[0].url, page('/b')); // high severity first
    assert.equal(out[0].suggestions[page('/a')].source, 'recommendation');
    assert.equal(out[0].suggestions[page('/b')], null);
    assert.equal(suggestMeta({ current: 'x', pageUrl: page('/a'), recommended: 'Totally generic marketing text that is long enough to pass the bounds check here.' }), null);
  });
});

describe('AUTO-ALT', () => {
  const snap = (over = {}) => ({ src: page('/wp-content/uploads/2025/12/pic.webp'), wpAttachmentId: 130, altState: 'missing', resourceKind: 'wp_media', ...over });
  test('only own-host media-library images that are not decorative', () => {
    const host = 'shop.example';
    assert.equal(eligibleImage(snap(), host), true);
    assert.equal(eligibleImage(snap({ src: 'https://www.facebook.com/tr?id=1&ev=PageView&noscript=1', wpAttachmentId: null }), host), false);
    assert.equal(eligibleImage(snap({ src: 'https://cdn.other.example/pic.webp' }), host), false);
    assert.equal(eligibleImage(snap({ ariaHidden: true }), host), false);
    assert.equal(eligibleImage(snap({ resourceKind: 'background' }), host), false);
  });
  test('batches images with their page, suggestions from figcaption', () => {
    const c = ctx({ altIssues: [
      { pageUrl: page('/a'), snapshot: snap({ figcaption: 'Our new reception area' }) },
      { pageUrl: page('/b'), snapshot: snap({ wpAttachmentId: 131, src: page('/wp-content/uploads/2025/12/two.webp') }) },
      { pageUrl: page('/c'), snapshot: snap() }, // same attachment again: once
    ] });
    const out = autoAltRule(c).candidates;
    assert.equal(out.length, 1);
    assert.equal(out[0].targets.length, 2);
    assert.deepEqual(out[0].targets[0], { kind: 'image', url: page('/wp-content/uploads/2025/12/pic.webp'), refId: '130', pageUrl: page('/a') });
    assert.equal(out[0].suggestions[page('/wp-content/uploads/2025/12/pic.webp')].value, 'Our new reception area');
  });
});

describe('AUTO-CTR', () => {
  const sc = (rows) => ({ searchConsole: { connected: true, pages: rows }, scFresh: { at: NOW, ageDays: 1, used: true } });
  test('impressions ≥200, position ≤10, ctr < half the expected', () => {
    assert.equal(expectedCtr(1.4), 0.28);
    const out = autoCtrRule(ctx(sc([
      { pageUrl: page('/a'), impressions: 861, ctr: 0.01, position: 3.2 },     // fires (expected 0.10)
      { pageUrl: page('/b'), impressions: 861, ctr: 0.08, position: 3.2 },     // CTR fine
      { pageUrl: page('/c'), impressions: 150, ctr: 0.001, position: 2 },      // too few impressions
      { pageUrl: page('/d'), impressions: 900, ctr: 0.001, position: 12.3 },   // not on page 1
      { pageUrl: 'https://www.other.example/x', impressions: 900, ctr: 0.001, position: 2 }, // other host
    ]))).candidates;
    assert.deepEqual(out.map((c) => c.targets[0].url), [page('/a')]);
    assert.equal(out[0].evidence.values.expectedCtr, 0.1);
    assert.equal(out[0].evidence.values.currentTitle, 'Title of /a page here');
  });
  test('stale Search Console -> note, no candidates', () => {
    const out = autoCtrRule(ctx({ searchConsole: { connected: true, pages: [] }, scFresh: { at: NOW, ageDays: 23, used: false } }));
    assert.equal(out.candidates.length, 0);
    assert.match(out.notes[0].text, /23 days old/);
  });
});

describe('DIY-REVIEW-REPLY', () => {
  test('up to 10 unreplied reviews, ids and stars only, impact 4 with a low rating', () => {
    const reviews = Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, stars: i === 0 ? 1 : 5, createdAt: new Date(NOW - i * 86400000) }));
    const out = diyReviewReplyRule(ctx({ gbp: { connected: true, locationId: 'L1' }, reviewsFresh: { at: NOW, ageDays: 1, used: true }, unrepliedReviews: reviews })).candidates;
    assert.equal(out.length, 1);
    assert.equal(out[0].targets.length, 10);
    assert.equal(out[0].impact, 4);
    assert.equal(out[0].evidence.values.totalUnreplied, 12);
    assert.ok(!JSON.stringify(out[0].evidence).includes('comment'));
  });
  test('stale reviews -> note', () => {
    const out = diyReviewReplyRule(ctx({ gbp: { connected: true, locationId: 'L1' }, reviewsFresh: { at: NOW, ageDays: 9, used: false } }));
    assert.match(out.notes[0].text, /9 days ago/);
  });
});

describe('DIY-RANK-DROP', () => {
  const kw = (over = {}) => ({ keyword: 'eye clinic parel', currentRank: 14, prevWeekRank: 9, rankingUrl: page('/a'), desktopScan: { status: 'success', rankStale: false, lastSuccessfulScanAt: new Date('2026-11-29T00:00:00Z') }, ...over });
  test('a real drop of ≥3 fires; stale, legacy, failed or out-of-range ranks do not', () => {
    const run = (k) => diyRankDropRule(ctx({ rankings: { keywords: [k] } }));
    assert.equal(run(kw()).candidates[0].evidence.values.drop, 5);
    assert.equal(run(kw()).candidates[0].impact, 5);
    assert.equal(run(kw({ currentRank: 11 })).candidates.length, 0);
    assert.equal(run(kw({ desktopScan: { status: 'scan_error', lastSuccessfulScanAt: NOW } })).candidates.length, 0);
    assert.equal(run(kw({ desktopScan: { status: 'success', rankStale: true, lastSuccessfulScanAt: NOW } })).candidates.length, 0);
    assert.equal(run(kw({ desktopScan: null })).candidates.length, 0);
    assert.equal(run(kw({ currentRank: null })).candidates.length, 0);
    const old = run(kw({ desktopScan: { status: 'success', lastSuccessfulScanAt: new Date('2026-11-01T00:00:00Z') } }));
    assert.equal(old.candidates.length, 0);
    assert.equal(old.notes[0].code, 'RANKS_STALE');
  });
});

describe('DEV-BROKEN-LINKS', () => {
  test('groups pages, impact 5 with server errors; dev tasks need includeDev', () => {
    const out = devBrokenLinksRule(ctx({ brokenLinkIssues: [{ issueCode: 'broken_links', pageUrl: page('/a'), links: [{ url: page('/x'), statusCode: 500 }] }] })).candidates;
    assert.equal(out[0].type, 'dev');
    assert.equal(out[0].impact, 5);
    out[0].score = { total: 30 };
    assert.equal(selectCandidates(out, { includeDev: false }).length, 0);
    assert.equal(selectCandidates(out, { includeDev: true }).length, 1);
  });
  test('pages that return an error are not described as broken links', () => {
    const [task] = devBrokenLinksRule(ctx({ brokenLinkIssues: [{ issueCode: '4xx_error_pages', pageUrl: page('/a'), links: [] }] })).candidates;
    assert.equal(templateExplanation(task).title, 'Fix 1 page returning an error');
    assert.doesNotMatch(buildAgentMessage(task), /broken link/i);
  });
  test('a task saved before the broken_links rule was removed is never confirmed as fixed', async () => {
    const task = { evidence: { values: { pages: [{ url: page('/a'), issueCode: 'broken_links' }] } }, targets: [{ url: page('/a') }] };
    assert.equal((await verifyBrokenLinks(task, { db: null })).status, null);
    assert.equal((await verifyBrokenLinks({ ...task, userMarkedDoneAt: new Date() }, { db: null })).status, 'pending');
  });
});

describe('batching labels, carry and cooldown helpers', () => {
  test('a type split into 2 tasks gets "(1 of 2)" / "(2 of 2)"', () => {
    const pages = Array.from({ length: 12 }, (_, i) => page(`/p${i}`));
    const pm = new Map(pages.map((u) => [normalizeUrlKey(u), { url: u, title: 't', scrapedAt: NOW, statusCode: 200 }]));
    const c = ctx({ pages: pm, titleIssues: pages.map((u) => ({ issueCode: 'title_missing', pageUrl: u, severity: 'medium' })) });
    const out = autoTitleRule(c).candidates;
    assert.equal(out.length, 2);
    assert.match(templateExplanation({ ...out[0], batch: { index: 1, of: 2 } }).title, /\(1 of 2\)$/);
    assert.doesNotMatch(templateExplanation({ ...out[0], batch: null }).title, /of 2/);
  });
  test('withoutTargets removes blocked targets and keeps suggestions aligned', () => {
    const cand = { catalogId: 'AUTO-TITLE', targets: [{ kind: 'page', url: page('/a') }, { kind: 'page', url: page('/b') }], suggestions: { [page('/a')]: { value: 'x' }, [page('/b')]: { value: 'y' } }, dedupeKey: 'k' };
    const blocked = new Map([['AUTO-TITLE', new Set([targetKey({ kind: 'page', url: page('/a') })])]]);
    const [out] = withoutTargets([cand], blocked);
    assert.deepEqual(out.targets.map((t) => t.url), [page('/b')]);
    assert.deepEqual(Object.keys(out.suggestions), [page('/b')]);
    assert.equal(withoutTargets([cand], new Map([['AUTO-TITLE', new Set(cand.targets.map(targetKey))]])).length, 0);
  });
  test('skip/snooze transitions', () => {
    assert.ok(canTransition('auto', 'suggested', 'skipped'));
    assert.ok(canTransition('diy', 'in_progress', 'skipped'));
    assert.equal(canTransition('auto', 'applied', 'skipped'), false);
    assert.ok(canTransition('diy', 'suggested', 'snoozed'));
    assert.ok(canTransition('diy', 'snoozed', 'suggested'));
  });
  test('scoring covers the new freshness sources', () => {
    const s = scoreCandidate({ impact: 4, effort: 1, freshnessSource: 'searchConsole' }, { searchConsole: { ageDays: 1 } }, { searchConsole: 7 });
    assert.equal(s.total, 20);
  });
});

describe('AI Agent handoff helpers', () => {
  const task = {
    _id: 'T1', catalogId: 'AUTO-TITLE', type: 'auto',
    targets: [{ kind: 'page', url: page('/a') }, { kind: 'page', url: page('/b') }],
    explanation: { title: 'Fix the page titles of 2 pages', why: 'These 2 pages have title problems.' },
  };
  test('the message reads like the owner\'s own request: plain words, a list, the limits — no ids or tool names', () => {
    const m = buildAgentMessage(task);
    assert.equal(m, 'Please help me fix the page titles of these 2 pages:\n• /a\n• /b\n\nRead each page and suggest a clear title, then propose it so I can approve it before anything changes. Only change these. Start with the first one only. Then tell me how many are left and ask me before doing the next one.');
    assert.doesNotMatch(m, /T1|AUTO-|propose_|task id/);
    const alt = buildAgentMessage({ catalogId: 'AUTO-ALT', type: 'auto', targets: [{ kind: 'image', url: page('/wp-content/uploads/2025/12/pic-1.webp'), refId: '130', pageUrl: `${HOST}/` }], evidence: { values: {} } });
    assert.match(alt, /^Please help me add alt text to this image:\n• pic-1\.webp \(on the home page\)/);
    assert.match(alt, /Only change this one\.$/);
    const manual = buildAgentMessage({ ...task, manualFallback: true });
    assert.match(manual, /I will make the change myself/);
    const big = { ...task, targets: Array.from({ length: 200 }, (_, i) => ({ kind: 'page', url: page(`/a-very-long-path-segment-number-${i}`) })) };
    const long = buildAgentMessage(big);
    assert.ok(long.length <= 1000);
    assert.match(long, /• and \d+ more/);
    assert.match(buildAgentMessage({ ...task, catalogId: 'DIY-GBP-POST', type: 'diy', targets: [{ kind: 'gbp_location' }] }), /Don't post it\. I will publish it myself\./);
    assert.match(buildAgentMessage({ catalogId: 'DIY-RANK-DROP', type: 'diy', targets: [], evidence: { values: { keyword: 'eye clinic', rankingUrl: page('/eye'), weekAgoRank: 9, currentRank: 15 } } }), /^My page \/eye dropped for “eye clinic” \(from #9 to #15 in about a week\)\. .*Don't change anything\.$/);
  });
  test('only changes for the task\'s own targets and tools are linked', () => {
    assert.equal(changeMatchesTask(task, { tool: 'meta_title', target: { url: `${page('/a')}/` } }), true);
    assert.equal(changeMatchesTask(task, { tool: 'meta_title', target: { url: page('/zzz') } }), false);
    assert.equal(changeMatchesTask(task, { tool: 'meta_description', target: { url: page('/a') } }), false);
    const alt = { catalogId: 'AUTO-ALT', targets: [{ kind: 'image', url: page('/img.webp'), refId: '130' }] };
    assert.equal(changeMatchesTask(alt, { tool: 'image_alt', target: { url: 'https://x/other.webp', id: 130 } }), true);
    assert.equal(changeMatchesTask(alt, { tool: 'image_alt', target: { url: 'https://x/other.webp', id: 131 } }), false);
  });
});

describe('page slots in selection', () => {
  const c = (catalogId, type, total, key, urls) => ({ catalogId, type, dedupeKey: key, targets: urls.map((u) => ({ kind: 'page', url: u })), score: { total } });
  test('a title batch and a meta batch on the same pages are both picked; title + CTR on one page collide', () => {
    const picked = selectCandidates([c('AUTO-TITLE', 'auto', 15, 't', [page('/a'), page('/b')]), c('AUTO-META', 'auto', 10, 'm', [page('/a')]), c('AUTO-CTR', 'auto', 12, 'x', [page('/b')])], { maxTasks: 7 });
    assert.deepEqual(picked.map((p) => p.dedupeKey).sort(), ['m', 't']);
  });
});
