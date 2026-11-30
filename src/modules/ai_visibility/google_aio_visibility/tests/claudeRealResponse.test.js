import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaudeResponse } from '../claude/claudeResponseParser.js';
import { analyzeClaudeResponse } from '../claude/claudeAnalysis.js';
import { buildTarget } from '../workers/runWorker.js';
import { toPagesFoundDto } from '../controllers/googleAioController.js';

/**
 * A REAL response from POST /v3/ai_optimization/claude/llm_responses/live (pasted from Postman on 2026-11-21, question "Which Eye hospitals
 * should I consider in parel?", model claude-sonnet-4-5, web_search true, country IN), trimmed to the sections that matter. Kept as a
 * regression test for the response shape: annotations carry title/url plus null start_index/end_index/text, web_search is a boolean, the
 * task cost is slightly higher than the result's money_spent, and search_results lists pages that were found but not cited.
 */
const t = (text, annotations = null) => ({ type: 'text', text, annotations });
const a = (title, url) => ({ title, url, start_index: null, end_index: null, text: null });
const REAL = {
  version: '0.1.20261117', status_code: 20000, status_message: 'Ok.', time: '11.6205 sec.', cost: 0.049726, tasks_count: 1, tasks_error: 0,
  tasks: [{
    id: '11210730-2891-0612-0000-3f4c51fb062a', status_code: 20000, status_message: 'Ok.', time: '11.5652 sec.', cost: 0.049726, result_count: 1,
    path: ['v3', 'ai_optimization', 'claude', 'llm_responses', 'live'],
    data: { api: 'ai_optimization', function: 'llm_responses', se: 'claude', user_prompt: 'Which Eye hospitals should I consider in parel?', model_name: 'claude-sonnet-4-5', max_output_tokens: 1500, temperature: 0.3, web_search: true, web_search_country_iso_code: 'IN' },
    result: [{
      model_name: 'claude-sonnet-4-5-20250929', input_tokens: 10047, output_tokens: 599, reasoning_tokens: 0, web_search: true, money_spent: 0.049126, datetime: '2026-11-21 07:30:23 +00:00',
      items: [{ type: 'message', sections: [
        t('Based on my search, here are the top eye hospitals you should consider in Parel, Mumbai:\n\n## Major Eye Hospitals in Parel:\n\n1. **Krishna Eye Centre**\n   - '),
        t('Located at 2-A, 2nd Floor, Trust House, Global Hospital Annexe, Dr Ernest Borges Road, Parel (E)', [a('Reach the 7 best eye hospitals in Mumbai', 'https://www.careinsurance.com/health-insurance/eye-hospitals-in-mumbai')]),
        t('\n   - '),
        t('Has a network of clinics across Dadar, Sion, and Parel, offering world-class ophthalmology services', [a('Top 10 Eye Hospitals in Mumbai for Exceptional Vision Care - Laxmi Eye Hospital', 'https://www.laxmieye.org/blog/top-eye-hospitals-mumbai/')]),
        t('\n   - '),
        t('Known for its focus on patient care, precision in diagnostic methods, and ethical practices', [a('Top 10 Eye Hospitals in Mumbai for Exceptional Vision Care - Laxmi Eye Hospital', 'https://www.laxmieye.org/blog/top-eye-hospitals-mumbai/')]),
        t('\n   - Open 24x7 with multiple ophthalmologists\n\n2. **KEM Hospital (Seth GS Medical College and KEM Hospital)**\n   - '),
        t('Located at Acharya Donde Marg, Parel, Mumbai – 400012, with 72 beds in the Ophthalmology department', [a('Reach the 7 best eye hospitals in Mumbai', 'https://www.careinsurance.com/health-insurance/eye-hospitals-in-mumbai')]),
        t('\n\n3. **ASG Eye Hospital**\n   - '),
        t('Offering varieties of eye treatment like cataract, glaucoma, retina, lasik surgery, oculoplastic, contoura & more', [a('Best Eye Hospital in Parel', 'https://www.asgeyehospital.com/hospital/parel-mumbai/')]),
        t('\n\n4. **Kbh Bachooali Eye & ENT Hospital**\n   - '),
        t('Located at No. 58/60, Jehangir Merwanji Street, Parel, Mumbai - 400012', [a('Kbh Bachooali Eye & Ent Hospital in Parel, Mumbai-400012', 'https://www.sulekha.com/kbh-bachooali-eye-ent-hospital-parel-mumbai-contact-address')]),
        t('\n\n5. **Shankar Netrika Eye Hospital**\n   - Also located in the Parel area\n\nThese hospitals offer a range of services from routine eye care to specialized treatments. Krishna Eye Centre and KEM Hospital appear to be particularly well-regarded options in the area.'),
      ] }],
      fan_out_queries: ['eye hospitals Parel Mumbai'],
      search_results: [
        { title: 'Best Eye Hospital in Parel', url: 'https://www.asgeyehospital.com/hospital/parel-mumbai/', date: '2026-08-04 07:30:23 +00:00', snippet: null },
        { title: 'Krishna Eye Centre - Parel, Ophthalmology Hospital in Mumbai', url: 'https://www.lybrate.com/mumbai/clinic/krishna-eye-centre-parel-parel', date: '2019-11-22 07:30:23 +00:00', snippet: null },
      ],
    }],
  }],
};

const KRISHNA = buildTarget({
  website: { targetHost: 'krishnaeyecentre.com' },
  business: { name: 'ASG Krishna Eye Centre | An ASG Eye Hospital', aliases: ['ASG Krishna Eye Centre'], nameSource: 'verified_business', nameVerified: true, nameReliability: { reliable: true }, competitors: [], industry: 'healthcare', industryLabel: 'Healthcare', services: ['LASIK', 'cataract surgery'] },
});

describe('a real Claude LLM Responses payload', () => {
  const parsed = parseClaudeResponse(REAL);

  test('is parsed: the answer in order, each cited page once, the model, tokens, cost and the web search', () => {
    assert.ok(parsed.text.startsWith('Based on my search, here are the top eye hospitals you should consider in Parel, Mumbai:'));
    assert.ok(parsed.text.includes('1. **Krishna Eye Centre**\n   - Located at 2-A, 2nd Floor, Trust House'), 'the sections around a citation join into one answer');
    assert.ok(parsed.text.endsWith('well-regarded options in the area.'));
    assert.deepEqual(parsed.references.map((r) => r.host), ['careinsurance.com', 'laxmieye.org', 'asgeyehospital.com', 'sulekha.com']);
    assert.equal(parsed.rejectedReferences, 0);
    assert.equal(parsed.cost, 0.049726, 'the billed task cost, not the slightly lower money_spent');
    assert.deepEqual([parsed.modelName, parsed.usage.inputTokens, parsed.usage.outputTokens, parsed.fanOutQueries], ['claude-sonnet-4-5-20250929', 10047, 599, ['eye hospitals Parel Mumbai']]);
    assert.equal(parsed.usage.webSearchCalls, null, 'the provider sends no web_search_calls count: unknown, not 0');
  });

  test('"Krishna Eye Centre" is a mention of the business (it is the shorter name krishnaeyecentre.com spells)', () => {
    assert.ok(KRISHNA.brandNames.includes('Krishna Eye Centre'));
    const a = analyzeClaudeResponse(parsed, KRISHNA);
    assert.equal(a.mention.mentioned, true);
    assert.equal(a.mention.matchedName, 'Krishna Eye Centre');
    assert.ok(a.mention.occurrences >= 2, 'named in the list and in the closing sentence');
  });

  test('the website is NOT cited: the page it links for the business is the group site asgeyehospital.com, which is not the verified domain', () => {
    const a = analyzeClaudeResponse(parsed, KRISHNA);
    assert.equal(a.referencesStatus, 'available');
    assert.equal(a.ownedCited, false);
    assert.deepEqual(a.ownedPages, []);
    assert.ok(a.externalDomains.includes('asgeyehospital.com'));
  });

  test('the same answer counts as a citation only once the group site is treated as owned', () => {
    const a = analyzeClaudeResponse(parsed, { ...KRISHNA, ownedHosts: ['krishnaeyecentre.com', 'asgeyehospital.com'] });
    assert.equal(a.ownedCited, true);
    assert.deepEqual(a.ownedPages, ['https://asgeyehospital.com/hospital/parel-mumbai']);
  });

  test('the pages Claude found are stored apart from the cited ones: the asgeyehospital page is both, the lybrate Krishna Eye Centre page was only found', () => {
    assert.deepEqual(parsed.searchResults.map((p) => p.host), ['asgeyehospital.com', 'lybrate.com']);
    assert.equal(parsed.searchResults[1].title, 'Krishna Eye Centre - Parel, Ophthalmology Hospital in Mumbai');
    assert.ok(parsed.searchResults[1].publishedAt instanceof Date);
    assert.equal(parsed.rawSearchResults.length, 2);
    assert.ok(!parsed.references.some((r) => r.host === 'lybrate.com'), 'a found page is not a cited source');
    const dto = toPagesFoundDto({ references: parsed.references, searchResults: parsed.searchResults });
    assert.deepEqual([dto.total, dto.alsoCited], [2, 1]);
    assert.deepEqual(dto.items.map((p) => p.domain), ['lybrate.com']);
    // and finding it changes nothing about the figures
    const a = analyzeClaudeResponse(parsed, KRISHNA);
    assert.deepEqual([a.mention.mentioned, a.ownedCited, a.ownedCitationCount], [true, false, 0]);
  });
});
