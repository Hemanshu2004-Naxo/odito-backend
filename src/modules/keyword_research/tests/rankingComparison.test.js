import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRankingComparison } from '../service/rankingComparisonService.js';

const row = (keyword, date, rank, device) => ({ keyword_normalized: keyword, scanned_at: new Date(`${date}T10:00:00Z`), current_rank: rank, ...(device ? { device } : {}) });
const cutoff = new Date('2026-11-18T23:59:59.999Z');

describe('tracked keyword comparison (pure)', () => {
  test('the baseline is the last check at or before the comparison day, per keyword and device', () => {
    const { baselines } = buildRankingComparison({
      keywords: ['a', 'b'], cutoff,
      rows: [row('a', '2026-11-10', 9), row('a', '2026-11-18', 7), row('a', '2026-11-20', 3), row('a', '2026-11-12', 12, 'mobile'), row('b', '2026-11-24', 5)],
    });
    assert.equal(baselines.a.desktop.rank, 7);
    assert.equal(baselines.a.mobile.rank, 12);
    assert.equal(baselines.b, undefined, 'no check that old: no baseline');
  });

  test('points run from the baseline to the latest check, one per day, and end at the current average', () => {
    const { points } = buildRankingComparison({
      keywords: ['a', 'b'], cutoff,
      rows: [row('a', '2026-11-18', 10), row('b', '2026-11-17', 20), row('a', '2026-11-20', 8), row('a', '2026-11-20', 6), row('b', '2026-11-25', 10)],
    });
    assert.deepEqual(points.map((p) => [p.date, p.desktop]), [['2026-11-18', 15], ['2026-11-20', 13], ['2026-11-25', 8]]);
    assert.equal(points[0].mobile, null);
  });

  test('a check where the site was not found is null, never averaged as a position', () => {
    const { baselines, points } = buildRankingComparison({ keywords: ['a', 'b'], cutoff, rows: [row('a', '2026-11-18', null), row('b', '2026-11-18', 4)] });
    assert.equal(baselines.a.desktop.rank, null);
    assert.equal(points[0].desktop, 4);
  });

  test('keywords that are no longer tracked are ignored; no history gives nothing', () => {
    assert.deepEqual(buildRankingComparison({ keywords: ['a'], cutoff, rows: [row('old', '2026-11-10', 1)] }), { baselines: {}, baselineAt: null, points: [] });
  });
});
