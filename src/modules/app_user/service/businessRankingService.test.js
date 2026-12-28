import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { rankBusinessResults, getBestMatch, hasGoodResults } from '../../../services/businessRankingService.js';

const place = (name, address = 'Main St, Nashik', rating = 4) => ({ name, address, rating });

describe('business search ranking', () => {
  test('best name + place first; the score is 50% name, 30% place, 20% rating; other fields are kept', () => {
    const ranked = rankBusinessResults([place('Zed', 'Pune', 1), { ...place('Acme', 'Main St, Nashik', 5), placeId: 'p1' }], 'acme', 'Nashik');
    assert.equal(ranked[0].placeId, 'p1');
    assert.equal(ranked[0].rankingScore, 1);
    assert.ok(ranked.every((b, i) => i === 0 || b.rankingScore <= ranked[i - 1].rankingScore));
  });

  test('part of the place counts partly; a missing rating counts as zero', () => {
    const [r] = rankBusinessResults([{ name: 'acme', address: 'Nashik' }], 'acme', 'Nashik India');
    assert.equal(r.rankingScore.toFixed(2), '0.65');
  });

  test('very weak matches are dropped; at most maxResults come back (5 by default)', () => {
    assert.deepEqual(rankBusinessResults([place('xyz', 'Pune', 0)], 'acme', 'Nashik'), []);
    const many = Array.from({ length: 8 }, () => place('acme'));
    assert.equal(rankBusinessResults(many, 'acme', 'Nashik').length, 5);
    assert.equal(rankBusinessResults(many, 'acme', 'Nashik', 2).length, 2);
  });

  test('empty input and a missing search are safe', () => {
    assert.deepEqual(rankBusinessResults([], 'a', 'b'), []);
    assert.deepEqual(rankBusinessResults(null, 'a', 'b'), []);
    assert.deepEqual(rankBusinessResults([place('a')], '', 'b'), [place('a')]);
    assert.equal(getBestMatch([]), null);
    assert.equal(hasGoodResults([]), false);
  });

  test('best match and the "good enough" limit', () => {
    const list = [{ rankingScore: 0.2 }, { rankingScore: 0.3 }];
    assert.equal(getBestMatch(list), list[1]);
    assert.equal(hasGoodResults(list), true);
    assert.equal(hasGoodResults(list, 0.31), false);
  });
});
