import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mapHomepageAuditToPdfData } from './homepageAuditPdfMapper.js';

const doc = (top_keywords) => ({ _id: 'a1', url: 'https://wowinfotech.com', snapshot: { url: 'https://wowinfotech.com', ...(top_keywords ? { top_keywords } : {}) } });
const item = (keyword, position, extra = {}) => ({
  keyword, position, position_absolute: position, etv: 100, search_volume: 720, keyword_difficulty: 12,
  intent: 'Navigational', relative_url: '/', rank_changes_known: true, previous_position: position + 2, ...extra,
});

describe('PDF mapper: Google page-1 keywords', () => {
  test('not saved on the audit -> not available (the PDF leaves the page out)', () => {
    assert.deepEqual(mapHomepageAuditToPdfData(doc()).sections.keywords, { available: false });
  });

  test('saved keywords -> cards from the page-1 metrics, rows with change and lowercased intent', () => {
    const k = mapHomepageAuditToPdfData(doc({
      target: 'wowinfotech.com',
      market: { location_name: 'India', language_name: 'English' },
      result: {
        totalCount: 74,
        metrics: { count: 74, etv: 1400, pos_1: 2, pos_2_3: 3, pos_4_10: 69 },
        items: [item('wowinfotech', 1), item('wow infotech', 1, { previous_position: null }), item('apps', 5, { rank_changes_known: false })],
      },
    })).sections.keywords;
    assert.equal(k.available, true);
    assert.equal(k.location, 'India');
    assert.deepEqual([k.totalCount, k.top3, k.rest4to10, k.traffic], [74, 5, 69, 1400]);
    assert.deepEqual(k.rows.map((r) => r.change.kind), ['up', 'new', 'unknown']);
    assert.equal(k.rows[0].change.amount, 2);
    assert.equal(k.rows[0].intent, 'navigational');
  });

  test('at most 10 rows (the Quick Audit top 10); a missing figure stays null, never 0', () => {
    const items = Array.from({ length: 30 }, (_, i) => item(`kw ${i}`, 3, { etv: undefined }));
    const k = mapHomepageAuditToPdfData(doc({ market: {}, result: { totalCount: 30, metrics: null, items } })).sections.keywords;
    assert.equal(k.rows.length, 10);
    assert.equal(k.rows[0].traffic, null);
    assert.equal(k.top3, null);
    assert.equal(k.totalCount, 30);
  });

  test('a domain with no page-1 keywords -> available with zeros and no rows', () => {
    const k = mapHomepageAuditToPdfData(doc({ market: { location_name: 'India' }, result: { totalCount: 0, metrics: null, items: [] } })).sections.keywords;
    assert.deepEqual([k.available, k.totalCount, k.top3, k.rows.length], [true, 0, 0, 0]);
  });
});
