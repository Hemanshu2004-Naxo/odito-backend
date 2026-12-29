import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaudeResponse, extractSearchResults } from '../claude/claudeResponseParser.js';
import { analyzeClaudeResponse } from '../claude/claudeAnalysis.js';
import { computeClaudeMetrics } from '../claude/claudeMetrics.js';
import { buildClaudeSuccessPatch } from '../claude/claudeStep.js';
import { getClaudeConfig } from '../claude/claudeConfig.js';
import { toPagesFoundDto, toClaudeEvidenceDto, toEvidenceDto } from '../controllers/googleAioController.js';

/**
 * "Pages Claude found (not cited)": the provider's `search_results`, kept apart from the cited sources. These tests pin the three rules:
 * extraction is defensive and deduplicated, a found page is never a citation or a mention, and old records without the field still work.
 */

const TARGET = { brandNames: ['Krishna Eye Centre'], brandMatchReliable: true, competitors: [], targetHost: 'krishnaeyecentre.com', ownedHosts: ['krishnaeyecentre.com'] };
const response = (text, { annotations = null, search_results } = {}) => ({
  status_code: 20000, tasks: [{
    id: 't1', status_code: 20000, cost: 0.05,
    result: [{ model_name: 'claude-sonnet-4-5-20250929', input_tokens: 10, output_tokens: 5, items: [{ type: 'message', sections: [{ type: 'text', text, annotations }] }], ...(search_results !== undefined ? { search_results } : {}) }],
  }],
});
const sr = (url, title = null, snippet = null, date = null) => ({ title, url, date, snippet });

describe('extractSearchResults', () => {
  test('keeps url, domain, title, snippet and date, with the address normalised', () => {
    const { items, rejected, raw } = extractSearchResults([sr('https://www.Practo.com/mumbai/eye/?utm_source=x#top', 'Practo Parel', 'Best clinics', '2026-08-04 07:30:23 +00:00')]);
    assert.equal(rejected, 0);
    assert.equal(items.length, 1);
    assert.deepEqual([items[0].url, items[0].normalizedUrl, items[0].host, items[0].title, items[0].snippet], ['https://www.Practo.com/mumbai/eye/?utm_source=x#top', 'https://practo.com/mumbai/eye', 'practo.com', 'Practo Parel', 'Best clinics']);
    assert.ok(items[0].publishedAt instanceof Date);
    assert.deepEqual(raw, [{ title: 'Practo Parel', url: 'https://www.Practo.com/mumbai/eye/?utm_source=x#top', date: '2026-08-04 07:30:23 +00:00', snippet: 'Best clinics' }], 'the provider entry is kept as received');
  });

  test('missing, null, empty and non-list values mean "nothing found", never an error', () => {
    for (const v of [undefined, null, [], 'text', 7, {}, { url: 'https://a.example' }, true]) {
      const r = extractSearchResults(v);
      assert.deepEqual(r.items, []);
      assert.equal(r.rejected, 0);
      assert.equal(r.raw === null || Array.isArray(r.raw), true);
    }
    assert.equal(extractSearchResults(undefined).raw, null);
    assert.deepEqual(extractSearchResults([]).raw, []);
  });

  test('drops malformed entries and unsafe addresses, and counts them', () => {
    const { items, rejected } = extractSearchResults([null, 'https://x.example', 5, [], {}, { title: 'no url' }, sr('javascript:alert(1)', 'bad'), sr('ftp://files.example/x', 'ftp'), sr('not a url', 'junk'), sr('https://user:pw@secret.example/', 'creds'), sr('https://good.example/page', 'Good')]);
    assert.deepEqual(items.map((p) => p.host), ['good.example']);
    assert.equal(rejected, 10);
  });

  test('the same page found twice is kept once, and a missing title or snippet is filled from the duplicate', () => {
    const { items } = extractSearchResults([
      sr('https://www.lybrate.com/mumbai/clinic/krishna/', null, null),
      sr('https://lybrate.com/mumbai/clinic/krishna?utm_campaign=z', 'Krishna Eye Centre - Parel', 'A clinic in Parel', '2019-11-22 07:30:23 +00:00'),
      sr('https://other.example/x', 'Other'),
    ]);
    assert.equal(items.length, 2);
    assert.deepEqual([items[0].url, items[0].title, items[0].snippet], ['https://www.lybrate.com/mumbai/clinic/krishna/', 'Krishna Eye Centre - Parel', 'A clinic in Parel']);
    assert.ok(items[0].publishedAt instanceof Date);
  });

  test('is bounded: at most 50 pages and 100 raw entries, strings capped, only plain values kept', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ ...sr(`https://site${i}.example/p`, `T${i}`), nested: { a: 1 }, list: [1], long: 'x'.repeat(5000) }));
    const { items, raw } = extractSearchResults(many);
    assert.equal(items.length, 50);
    assert.equal(raw.length, 100);
    assert.equal(raw[0].long.length, 2000);
    assert.ok(!('nested' in raw[0]) && !('list' in raw[0]));
  });

  test('an unparseable date is null, not a crash', () => {
    assert.equal(extractSearchResults([sr('https://a.example/x', 'A', null, 'yesterday-ish')]).items[0].publishedAt, null);
  });
});

describe('the answer parses whatever search_results holds', () => {
  test('a garbage search_results never fails or changes the answer, its sources or its cost', () => {
    const base = parseClaudeResponse(response('Krishna Eye Centre is good.', { annotations: [{ title: 'S', url: 'https://src.example/a' }] }));
    for (const bad of ['oops', 12, [null, 3, {}], { not: 'a list' }]) {
      const p = parseClaudeResponse(response('Krishna Eye Centre is good.', { annotations: [{ title: 'S', url: 'https://src.example/a' }], search_results: bad }));
      assert.equal(p.text, base.text);
      assert.deepEqual(p.references, base.references);
      assert.equal(p.cost, base.cost);
      assert.deepEqual(p.searchResults, []);
    }
    assert.deepEqual(base.searchResults, []);
    assert.equal(base.rawSearchResults, null);
  });
});

describe('found pages are never citations or mentions', () => {
  const cfg = getClaudeConfig({});
  const withFound = (text, found, annotations = null) => parseClaudeResponse(response(text, { annotations, search_results: found }));
  const OWNED_FOUND = [sr('https://krishnaeyecentre.com/lasik', 'Krishna Eye Centre LASIK'), sr('https://www.lybrate.com/clinic/krishna-eye-centre', 'Krishna Eye Centre - Parel')];

  test('the analysis of an answer is identical with and without found pages', () => {
    const text = 'Try Gleneagles for cataract surgery.';
    const ann = [{ title: 'G', url: 'https://www.gleneagleshospitals.co.in/x' }];
    // Only the separate "found, not cited" note may differ.
    const { retrievedNotCited: yes, ...withPages } = analyzeClaudeResponse(withFound(text, OWNED_FOUND, ann), TARGET);
    const { retrievedNotCited: unknown, ...without } = analyzeClaudeResponse(withFound(text, undefined, ann), TARGET);
    assert.deepEqual(withPages, without);
    assert.deepEqual([yes, unknown], [true, false]);
  });

  test('your website among the found pages is NOT a citation, and a brand name in a found page title is NOT a mention', () => {
    const a = analyzeClaudeResponse(withFound('Try Gleneagles for cataract surgery.', OWNED_FOUND, [{ title: 'G', url: 'https://www.gleneagleshospitals.co.in/x' }]), TARGET);
    assert.equal(a.mention.mentioned, false);
    assert.equal(a.ownedCited, false);
    assert.deepEqual(a.ownedPages, []);
    assert.equal(a.ownedCitationCount, 0);
    assert.ok(!a.references.some((r) => r.host === 'krishnaeyecentre.com'));
  });

  test('a mention still needs the answer text to contain the brand itself', () => {
    const a = analyzeClaudeResponse(withFound('Krishna Eye Centre is a good option.', undefined), TARGET);
    assert.equal(a.mention.mentioned, true);
  });

  test('run metrics are identical with and without found pages, and only the stored fields differ', () => {
    const part = (found) => {
      const result = { ...withFound('Krishna Eye Centre is good.', found, [{ title: 'K', url: 'https://krishnaeyecentre.com/a' }]), request: { user_prompt: 'q' } };
      return { status: 'succeeded', ...buildClaudeSuccessPatch({ result, target: TARGET, config: cfg, now: new Date() }) };
    };
    const metricsOf = (found) => computeClaudeMetrics([1, 2, 3, 4, 5].map((n) => ({ questionId: `q${n}`, position: n, status: 'succeeded', claude: part(found) })), TARGET, { costUnit: 'USD' });
    assert.deepEqual(metricsOf(OWNED_FOUND), metricsOf(undefined));
    assert.equal(metricsOf(OWNED_FOUND).websiteCitation.count, 5);
    assert.equal(metricsOf(OWNED_FOUND).uniqueCitedPages.citationOccurrences, 5);
  });

  test('the success patch stores found pages and the raw list next to, not inside, the cited sources', () => {
    const result = { ...withFound('Some answer.', OWNED_FOUND, [{ title: 'S', url: 'https://src.example/a' }]), request: { user_prompt: 'q' }, attempts: 1 };
    const p = buildClaudeSuccessPatch({ result, target: TARGET, config: cfg, now: new Date() });
    assert.deepEqual(p.searchResults.map((x) => x.host), ['krishnaeyecentre.com', 'lybrate.com']);
    assert.equal(p.rawSearchResults.length, 2);
    assert.equal(p.searchResultsRejected, 0);
    assert.deepEqual(p.references.map((r) => r.host), ['src.example']);
  });
});

describe('what the API shows', () => {
  const stored = (extra = {}) => ({
    status: 'succeeded', references: [{ url: 'https://www.asgeyehospital.com/hospital/parel-mumbai/', normalizedUrl: 'https://asgeyehospital.com/hospital/parel-mumbai', host: 'asgeyehospital.com', kind: 'reference' }],
    searchResults: [
      { url: 'https://www.asgeyehospital.com/hospital/parel-mumbai/', normalizedUrl: 'https://asgeyehospital.com/hospital/parel-mumbai', host: 'asgeyehospital.com', title: 'Best Eye Hospital in Parel' },
      { url: 'https://www.lybrate.com/mumbai/clinic/krishna-eye-centre-parel-parel', normalizedUrl: 'https://lybrate.com/mumbai/clinic/krishna-eye-centre-parel-parel', host: 'lybrate.com', title: 'Krishna Eye Centre - Parel', snippet: 'A clinic', publishedAt: new Date('2019-11-22T07:30:23Z') },
    ],
    ...extra,
  });

  test('a page that is also a cited source is left out of the uncited list and counted as already cited', () => {
    const dto = toPagesFoundDto(stored());
    assert.deepEqual([dto.total, dto.alsoCited], [2, 1]);
    assert.deepEqual(dto.items.map((p) => p.url), ['https://www.lybrate.com/mumbai/clinic/krishna-eye-centre-parel-parel']);
    assert.deepEqual([dto.items[0].domain, dto.items[0].title, dto.items[0].snippet], ['lybrate.com', 'Krishna Eye Centre - Parel', 'A clinic']);
  });

  test('is shown only in the detail view, and never changes the cited sources or the mention and citation figures', () => {
    const base = { ...stored(), analysis: { mention: { mentioned: false }, ownedCited: false, referencesStatus: 'available', ownedPages: [], competitors: [] } };
    const list = toClaudeEvidenceDto(base);
    const detail = toClaudeEvidenceDto(base, { detail: true });
    assert.equal(list.pagesFound, undefined);
    assert.equal(detail.pagesFound.items.length, 1);
    assert.deepEqual(detail.references.map((r) => r.host), ['asgeyehospital.com'], 'cited sources are unchanged');
    assert.deepEqual([detail.brandMentioned, detail.websiteCited, detail.referenceCount], [list.brandMentioned, list.websiteCited, list.referenceCount]);
    assert.equal(detail.referenceCount, 1);
  });

  test('recorded-but-empty is an empty result, and an answer captured before this existed is "unknown" (null), not "none"', () => {
    assert.deepEqual(toPagesFoundDto({ searchResults: [], references: [] }), { total: 0, alsoCited: 0, items: [] });
    const historical = stored();
    delete historical.searchResults;
    assert.equal(toPagesFoundDto(historical), null);
    assert.equal(toClaudeEvidenceDto(historical, { detail: true }).pagesFound, null);
    assert.equal(toPagesFoundDto(null), null);
  });

  test('a failed or unsent answer has no found pages, and a Google-only evidence document is unaffected', () => {
    assert.equal(toClaudeEvidenceDto(stored({ status: 'failed' }), { detail: true }).pagesFound, null);
    const e = toEvidenceDto({ runId: 'r', questionId: 'q', status: 'succeeded', aiOverview: { present: false }, claude: null }, { detail: true });
    assert.equal(e.claude, null);
  });

  test('tolerates malformed stored entries', () => {
    const dto = toPagesFoundDto({ references: undefined, searchResults: [null, {}, { url: '' }, { url: 'https://ok.example/p', normalizedUrl: 'https://ok.example/p', host: 'ok.example' }] });
    assert.deepEqual(dto.items.map((p) => p.url), ['https://ok.example/p']);
  });
});
