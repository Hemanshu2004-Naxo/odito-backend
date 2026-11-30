import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveDomainAliases } from '../../shared/services/businessProfileService.js';
import { brandNamesFor, buildTarget } from '../workers/runWorker.js';
import { extendBrandNames } from '../services/reanalyseService.js';
import { analyzeClaudeResponse } from '../claude/claudeAnalysis.js';

/**
 * The shorter business name a domain confirms. Found on a real run: Claude wrote "Krishna Eye Centre" while the verified listing is
 * "ASG Krishna Eye Centre | An ASG Eye Hospital", so every answer that named the business was counted as "not mentioned".
 */

describe('deriveDomainAliases', () => {
  test('drops the group prefix only when the domain spells the shorter name', () => {
    assert.deepEqual(deriveDomainAliases('ASG Krishna Eye Centre | An ASG Eye Hospital', 'krishnaeyecentre.com'), ['Krishna Eye Centre']);
    assert.deepEqual(deriveDomainAliases('ASG Krishna Eye Centre', 'www.krishnaeyecentre.com'), ['Krishna Eye Centre']);
    assert.deepEqual(deriveDomainAliases('Dr Smith Dental Clinic', 'smithdentalclinic.co.in'), ['Smith Dental Clinic']);
  });
  test('never invents a name the domain does not spell', () => {
    assert.deepEqual(deriveDomainAliases('ASG Krishna Eye Centre', 'asgeyehospital.com'), []);
    assert.deepEqual(deriveDomainAliases('ASG Krishna Eye Centre', 'example.com'), []);
    assert.deepEqual(deriveDomainAliases('Krishna Eye Centre', 'krishnaeyecentre.com'), [], 'the full name is not an alias of itself');
  });
  test('needs at least two words and a long enough domain label', () => {
    assert.deepEqual(deriveDomainAliases('ASG Centre', 'centre.com'), []);
    assert.deepEqual(deriveDomainAliases('Acme Co', 'co.com'), []);
    assert.deepEqual(deriveDomainAliases(null, 'krishnaeyecentre.com'), []);
    assert.deepEqual(deriveDomainAliases('ASG Krishna Eye Centre', null), []);
  });
});

describe('the run target', () => {
  const profile = (over = {}) => ({
    website: { targetHost: 'krishnaeyecentre.com' },
    business: { name: 'ASG Krishna Eye Centre | An ASG Eye Hospital', aliases: ['ASG Krishna Eye Centre'], nameSource: 'verified_business', nameVerified: true, nameReliability: { reliable: true }, competitors: [], industry: 'healthcare', industryLabel: 'Healthcare', services: ['LASIK', 'cataract surgery'], ...over },
  });
  test('matches the business by the verified name, its aliases AND the shorter name its domain confirms', () => {
    assert.deepEqual(brandNamesFor(profile()), ['ASG Krishna Eye Centre | An ASG Eye Hospital', 'ASG Krishna Eye Centre', 'Krishna Eye Centre']);
    assert.deepEqual(buildTarget(profile()).brandNames, ['ASG Krishna Eye Centre | An ASG Eye Hospital', 'ASG Krishna Eye Centre', 'Krishna Eye Centre']);
  });
  test('a derived short name that only describes the category is not used', () => {
    const p = profile({ name: 'ASG Eye Hospital', aliases: [], services: ['eye hospital'], industry: 'eye hospital', industryLabel: 'Eye Hospital' });
    p.website.targetHost = 'eyehospital.com';
    assert.deepEqual(brandNamesFor(p), ['ASG Eye Hospital']);
  });
  test('a name the answer uses is now a mention (and the full listing name still is)', () => {
    const target = buildTarget(profile());
    const answer = (text) => ({ text, markdown: text, references: [] });
    assert.equal(analyzeClaudeResponse(answer('Krishna Eye Centre has a doctor in Parel.'), target).mention.mentioned, true);
    assert.equal(analyzeClaudeResponse(answer('ASG Krishna Eye Centre has a doctor in Parel.'), target).mention.mentioned, true);
    assert.equal(analyzeClaudeResponse(answer('Gleneagles Hospital Parel is another option.'), target).mention.mentioned, false);
  });
  test('extendBrandNames adds the domain name to a stored target without removing anything', () => {
    const names = extendBrandNames({ brandNames: ['ASG Krishna Eye Centre | An ASG Eye Hospital', 'ASG Krishna Eye Centre'], targetHost: 'krishnaeyecentre.com' });
    assert.deepEqual(names, ['ASG Krishna Eye Centre | An ASG Eye Hospital', 'ASG Krishna Eye Centre', 'Krishna Eye Centre']);
    assert.deepEqual(extendBrandNames({ brandNames: ['ASG Eye Hospital'], targetHost: 'asgeye.example' }), ['ASG Eye Hospital']);
  });
});
