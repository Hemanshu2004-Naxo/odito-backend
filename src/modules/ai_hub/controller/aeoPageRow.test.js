import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { toAeoPageRow } from './aiHubController.js';

describe('toAeoPageRow (the "Are your pages answer-ready?" row)', () => {
  test('reads the four checks from the stored page analysis', () => {
    assert.deepEqual(toAeoPageRow({
      url: 'https://a.com/faq', content: { h1: ['Questions about LASIK'], has_direct_answer: true },
      faq: { visible_present: true, visible_qa_count: 6, schema_present: true, all_matched: true }, schema: { speakable: { cssSelector: ['.answer'] } },
    }), { url: 'https://a.com/faq', title: 'Questions about LASIK', answer_first: 'yes', faq_section: 'yes', faq_schema: 'yes', voice: 'yes' });
  });

  test('FAQ markup whose questions are not on the page is only partly done; missing data is "no", never invented', () => {
    assert.deepEqual(toAeoPageRow({ url: 'https://a.com/', faq: { schema_present: true, all_matched: false, visible_qa_count: 0 } }),
      { url: 'https://a.com/', title: null, answer_first: 'no', faq_section: 'no', faq_schema: 'partly', voice: 'no' });
  });
});
