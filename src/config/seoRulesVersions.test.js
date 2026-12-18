import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_SEO_RULES_VERSION, SEO_RULES_VERSIONS, buildRulesNotice, RULES_NOTICE_DAYS, REQUIRED_SIGNALS_VERSION } from './seoRulesVersions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pyFile = path.resolve(here, '../../../python_workers/shared/seo_rules_version.py');

test('current version matches the python auditor and every python version has a note', () => {
  const src = fs.readFileSync(pyFile, 'utf8');
  const current = src.match(/^SEO_RULES_VERSION\s*=\s*"([^"]+)"/m)[1];
  assert.equal(CURRENT_SEO_RULES_VERSION, current);
  const listed = [...src.matchAll(/^\s{4}"(\d{4}-\d{2}-\d{2}\.\d+)":\s*\{/gm)].map((m) => m[1]);
  assert.ok(listed.length > 0);
  for (const v of listed) assert.ok(SEO_RULES_VERSIONS[v], `missing note for ${v}`);
});

test('notice shows while recent, and while pages still need a re-crawl', () => {
  const date = new Date(`${SEO_RULES_VERSIONS[CURRENT_SEO_RULES_VERSION].date}T12:00:00Z`);
  const soon = buildRulesNotice({ pagesTotal: 10, pagesNeedingRecrawl: 0, now: date });
  assert.equal(soon.version, CURRENT_SEO_RULES_VERSION);
  assert.equal(soon.pagesNeedingRecrawl, 0);

  const later = new Date(date.getTime() + (RULES_NOTICE_DAYS + 1) * 86_400_000);
  assert.equal(buildRulesNotice({ pagesTotal: 10, pagesNeedingRecrawl: 0, now: later }), null);
  assert.equal(buildRulesNotice({ pagesTotal: 10, pagesNeedingRecrawl: 3, now: later }).pagesNeedingRecrawl, 3);
});

test('stale count never exceeds the total', () => {
  const n = buildRulesNotice({ pagesTotal: 2, pagesNeedingRecrawl: 9, now: new Date('2026-12-11T00:00:00Z') });
  assert.equal(n.pagesNeedingRecrawl, 2);
});

test('minSignalsVersion matches python, and the current one equals the extractor SIGNALS_VERSION', () => {
  const src = fs.readFileSync(pyFile, 'utf8');
  for (const m of src.matchAll(/^\s{4}"(\d{4}-\d{2}-\d{2}\.\d+)":\s*\{([\s\S]*?)\n\s{4}\}/gm)) {
    const min = Number(m[2].match(/"min_signals_version":\s*(\d+)/)[1]);
    assert.equal(SEO_RULES_VERSIONS[m[1]].minSignalsVersion, min, m[1]);
  }
  const extractor = fs.readFileSync(path.resolve(here, '../../../python_workers/scraper/shared/page_structure_signals.py'), 'utf8');
  assert.equal(Number(extractor.match(/^SIGNALS_VERSION\s*=\s*(\d+)/m)[1]), REQUIRED_SIGNALS_VERSION);
});

test('notice lists every update still in the window, newest first', () => {
  const n = buildRulesNotice({ pagesTotal: 5, pagesNeedingRecrawl: 5, now: new Date('2026-12-11T00:00:00Z') });
  assert.deepEqual(n.changes.map((c) => c.version), ['2026-12-10.2', '2026-12-10.1']);
});

test('the 2026-12-14 Article-schema update is listed from its date, newest first', () => {
  const n = buildRulesNotice({ pagesTotal: 5, pagesNeedingRecrawl: 5, now: new Date('2026-12-14T08:00:00Z') });
  assert.deepEqual(n.changes.map((c) => c.version).slice(0, 6), ['2026-12-14.4', '2026-12-14.3', '2026-12-14.2', '2026-12-14.1', '2026-12-12.1', '2026-12-10.2']);
  assert.equal(n.version, '2026-12-14.4');
  assert.match(n.changes[0].summary, /sameAs/);
  assert.match(n.changes[1].summary, /treated as one/);
  assert.match(n.changes[2].summary, /Organization schema check/);
  assert.match(n.changes[3].summary, /Article schema missing/);
});
