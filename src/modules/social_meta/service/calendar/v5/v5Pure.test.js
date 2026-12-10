import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { defaultFormatMix, scaleFormatMix, validateFormatMix, assignFormats, adjacencyReport } from './formatPlan.js';
import { isValidTimeZone, canonicalTimeZone, timeFromWindows, planPostTime, localToUtc } from './postTime.js';
import { validateKeyDates, validateOffers, attachKeyDates } from './requestInputs.js';
import { topicSimilarity, findSimilarTopics, SIMILARITY_THRESHOLD } from './topicSimilarity.js';
import { unsupportedClaims } from './claims.js';
import { validateMonthPlanRequest, planMonthSlots } from './monthPlanSlots.js';
import { allocatePillars } from '../calendarPlanner.js';

/** Pure tests for calendar v5 PART 1: everything code decides before an AI call. No AI, no database. */

const TODAY = '2027-01-01';
const STRATEGY = {
  contentPillars: [
    { name: 'Educate', suggestedPercentage: 40 }, { name: 'Trust', suggestedPercentage: 25 },
    { name: 'Offers', suggestedPercentage: 20 }, { name: 'Community', suggestedPercentage: 15 },
  ],
  postingStrategy: { recommendedDays: ['monday', 'wednesday', 'friday'], recommendedTimeWindows: ['6-8 PM weekdays'] },
  platformStrategy: [{ platform: 'instagram', postsPerWeek: 2 }, { platform: 'facebook', postsPerWeek: 1 }],
};
const REQ = { startDate: '2027-02-01', postsPerWeek: 3, platforms: ['instagram'], timezone: 'Asia/Kolkata' };

describe('format mix', () => {
  test('default is 6 Static / 6 Carousel - v5 has no Reels', () => {
    assert.deepEqual(defaultFormatMix(), { static_post: 6, carousel: 6 });
  });

  test('6/6 alternates exactly on 12 slots', () => {
    const { formats, adjacentRepeats } = assignFormats(12, defaultFormatMix());
    assert.equal(formats.filter((f) => f === 'static_post').length, 6);
    assert.equal(formats.filter((f) => f === 'carousel').length, 6);
    assert.equal(adjacentRepeats, 0);
    formats.forEach((f, i) => { if (i) assert.notEqual(f, formats[i - 1]); });
  });

  test('user mixes: repeats are counted when they cannot be avoided', () => {
    assert.equal(assignFormats(12, { static_post: 7, carousel: 5 }).adjacentRepeats, 1);
    const forced = assignFormats(12, { static_post: 10, carousel: 2 });
    assert.equal(forced.formats.length, 12);
    assert.equal(forced.formats.filter((f) => f === 'static_post').length, 10);
    assert.ok(forced.adjacentRepeats > 0);
  });

  test('months with 8, 13 and 16 posts scale the mix with exact totals', () => {
    for (const total of [8, 13, 16]) {
      const mix = scaleFormatMix(defaultFormatMix(), total);
      assert.equal(mix.static_post + mix.carousel, total, `total ${total}`);
      assert.ok(assignFormats(total, mix).adjacentRepeats <= total % 2, `fewest repeats for ${total}`);
    }
    assert.deepEqual(scaleFormatMix(defaultFormatMix(), 13), { static_post: 7, carousel: 6 });
    assert.deepEqual(scaleFormatMix({ static_post: 8, carousel: 4 }, 9), { static_post: 6, carousel: 3 });
  });

  test('validation: totals, whole numbers, unknown formats (a Reel is unknown)', () => {
    assert.deepEqual(validateFormatMix(undefined, { total: 12 }).value, { static_post: 6, carousel: 6 });
    assert.equal(validateFormatMix({ static_post: 6, carousel: 5 }, { total: 12 }).error.code, 'FORMAT_MIX_TOTAL');
    assert.equal(validateFormatMix({ static_post: 1.5, carousel: 10.5 }, { total: 12 }).error.code, 'INVALID_FORMAT_MIX');
    assert.equal(validateFormatMix({ video: 12 }, { total: 12 }).error.code, 'INVALID_FORMAT_MIX');
    assert.equal(validateFormatMix({ reel: 2, static_post: 5, carousel: 5 }, { total: 12 }).error.code, 'INVALID_FORMAT_MIX');
    assert.deepEqual(validateFormatMix({ static_post: 4, carousel: 8 }, { total: 12 }).value, { static_post: 4, carousel: 8 });
  });
});

describe('pillar rounding on 12 posts', () => {
  test('40/25/20/15 -> nearest whole counts summing to 12', () => {
    const slots = Array.from({ length: 12 }, (_, i) => ({ index: i }));
    const { distribution } = allocatePillars(slots, STRATEGY.contentPillars);
    assert.deepEqual(distribution.map((d) => d.plannedCount), [5, 3, 2, 2]);
    assert.equal(distribution.reduce((s, d) => s + d.plannedCount, 0), 12);
  });
});

describe('time and dates', () => {
  test('timezones', () => {
    assert.ok(isValidTimeZone('Asia/Kolkata'));
    assert.ok(isValidTimeZone('America/New_York'));
    assert.ok(!isValidTimeZone('Mars/Base'));
    assert.ok(!isValidTimeZone(''));
    assert.equal(canonicalTimeZone('asia/kolkata'), 'Asia/Kolkata');
  });

  test('the posting time comes from the strategy window, else 18:00, always a starting estimate', () => {
    assert.equal(timeFromWindows(['6-8 PM weekdays']), '18:00');
    assert.equal(timeFromWindows(['18:30-20:00']), '18:30');
    assert.equal(timeFromWindows(['Lunch 12:30 pm - 2 pm']), '12:30');
    assert.equal(timeFromWindows(['7am commute']), '07:00');
    assert.equal(timeFromWindows(['around 6']), null); // am or pm? not guessed
    assert.deepEqual(planPostTime(STRATEGY), { postTime: '18:00', timeBasis: 'starting_estimate' });
    assert.deepEqual(planPostTime({}), { postTime: '18:00', timeBasis: 'starting_estimate' });
  });

  test('Asia/Kolkata (no DST) and America/New_York across the DST weeks', () => {
    assert.equal(localToUtc('2027-02-01', '18:00', 'Asia/Kolkata'), '2027-02-01T12:30:00.000Z');
    assert.equal(localToUtc('2027-03-12', '18:00', 'America/New_York'), '2027-03-12T23:00:00.000Z'); // EST, before the change
    assert.equal(localToUtc('2027-03-15', '18:00', 'America/New_York'), '2027-03-15T22:00:00.000Z'); // EDT, after
    assert.equal(localToUtc('2027-03-14', '02:30', 'America/New_York'), '2027-03-14T07:30:00.000Z'); // the gap: moved forward to 03:30 EDT
    assert.equal(localToUtc('2027-11-07', '01:30', 'America/New_York'), '2027-11-07T05:30:00.000Z'); // twice: the first one (EDT)
    assert.equal(localToUtc('2027-02-30', '18:00', 'UTC'), null);
    assert.equal(localToUtc('2027-02-01', '25:00', 'UTC'), null);
  });

  test('dates never shift with the timezone: the same request in two zones gives the same dates', () => {
    const a = validateMonthPlanRequest({ ...REQ, timezone: 'Asia/Kolkata' }, { today: TODAY });
    const b = validateMonthPlanRequest({ ...REQ, timezone: 'America/New_York' }, { today: TODAY });
    const sa = planMonthSlots(a.value, STRATEGY, 'seed').slots.map((s) => s.date);
    const sb = planMonthSlots(b.value, STRATEGY, 'seed').slots.map((s) => s.date);
    assert.deepEqual(sa, sb);
  });
});

describe('the month plan request and its slots', () => {
  test('a February at 3 a week: 12 posts, 6/6, no adjacent format, pillars and time decided in code', () => {
    const req = validateMonthPlanRequest(REQ, { today: TODAY, recommendedDays: STRATEGY.postingStrategy.recommendedDays });
    assert.ok(req.value, JSON.stringify(req.error));
    assert.equal(req.value.endDate, '2027-02-28');
    assert.equal(req.value.totalPosts, 12);
    const plan = planMonthSlots(req.value, STRATEGY, 'p|v1');
    assert.equal(plan.slots.length, 12);
    assert.deepEqual(plan.formatCounts, { static_post: 6, carousel: 6 });
    assert.equal(plan.adjacency.sameFormat, 0);
    assert.ok(plan.slots.every((s) => s.postTime === '18:00' && s.timeBasis === 'starting_estimate' && s.pillar && s.platforms[0] === 'instagram'));
    assert.deepEqual(plan.pillarDistribution.map((d) => d.plannedCount), [5, 3, 2, 2]);
    // deterministic for a seed
    assert.deepEqual(planMonthSlots(req.value, STRATEGY, 'p|v1').slots, plan.slots);
  });

  test('the timezone comes from the profile when the request has none; unknown fields are refused', () => {
    assert.equal(validateMonthPlanRequest({ ...REQ, canFilmReels: true }, { today: TODAY }).error.code, 'UNKNOWN_FIELD');
    const { timezone: _t, ...noTz } = REQ;
    assert.equal(validateMonthPlanRequest(noTz, { today: TODAY }).error.code, 'INVALID_TIMEZONE');
    assert.equal(validateMonthPlanRequest(noTz, { today: TODAY, profileTimezone: 'Asia/Kolkata' }).value.timezone, 'Asia/Kolkata');
    assert.equal(validateMonthPlanRequest({ ...REQ, months: 3 }, { today: TODAY }).error.code, 'UNKNOWN_FIELD');
  });

  test('a Reel can never be requested', () => {
    assert.equal(validateMonthPlanRequest({ ...REQ, formatMix: { reel: 2, static_post: 5, carousel: 5 } }, { today: TODAY }).error.code, 'INVALID_FORMAT_MIX');
  });
});

describe('key dates and offers', () => {
  const month = { startDate: '2027-02-01', endDate: '2027-02-28' };
  test('validation', () => {
    assert.equal(validateKeyDates([{ date: '2027-03-02', name: 'Late' }], month).error.code, 'INVALID_KEY_DATES');
    assert.equal(validateKeyDates([{ date: '2027-02-14', name: '' }], month).error.code, 'INVALID_KEY_DATES');
    assert.equal(validateKeyDates([{ date: '2027-02-14', name: 'X', type: 'party' }], month).error.code, 'INVALID_KEY_DATES');
    assert.deepEqual(validateKeyDates([{ date: '2027-02-14', name: '  Open  day ' }], month).value, [{ date: '2027-02-14', name: 'Open day', type: 'event', details: null }]);
    assert.equal(validateOffers([{ name: 'A' }, { name: 'a' }]).error.code, 'INVALID_OFFERS');
    assert.deepEqual(validateOffers([{ name: 'Free eye check', details: 'Sundays', validUntil: '2027-02-28' }]).value, [{ name: 'Free eye check', details: 'Sundays', validUntil: '2027-02-28' }]);
  });

  test('a key date goes to the slot on the day, else the nearest before, else after; one per slot; far ones are reported', () => {
    const slots = [{ date: '2027-02-01' }, { date: '2027-02-03' }, { date: '2027-02-05' }, { date: '2027-02-12' }];
    const { occasions, unplaced } = attachKeyDates(slots, [
      { date: '2027-02-03', name: 'On the day' },
      { date: '2027-02-06', name: 'Day after a post' },
      { date: '2027-02-09', name: 'Nothing before, three days after' },
      { date: '2027-02-25', name: 'Far' },
    ]);
    assert.equal(occasions[1].name, 'On the day');
    assert.equal(occasions[2].name, 'Day after a post');
    assert.equal(occasions[3].name, 'Nothing before, three days after');
    assert.equal(occasions[0], null);
    assert.deepEqual(unplaced.map((k) => k.name), ['Far']);
  });
});

describe('topic similarity (English, Hindi, Marathi)', () => {
  const same = [
    ['Why Google shows the wrong title for your page', 'Why Google shows a different title for your page'],
    ['The 3 things in a Google result', 'What the 3 parts of a Google result mean'],
    ['Write a meta description that gets clicks', 'Meta descriptions that earn clicks'],
    ['गूगल पर अपनी रैंकिंग कैसे बढ़ाएं', 'गूगल पर रैंकिंग कैसे बढ़ाएँ'],
    ['गुगलवर तुमची रँकिंग कशी वाढवायची', 'गुगलवर रँकिंग वाढवण्याचे मार्ग'],
    ['Eye check-up before Diwali', 'Diwali eye care tips'],
  ];
  const different = [
    ['The 3 things in a Google result', 'How to reply to bad reviews'],
    ['Meta description tips', 'Google Business Profile photos'],
    ['गूगल पर अपनी रैंकिंग कैसे बढ़ाएं', 'अच्छे रिव्यू का जवाब कैसे दें'],
    ['गुगलवर तुमची रँकिंग कशी वाढवायची', 'ग्राहकांच्या प्रतिक्रियांना उत्तर कसे द्यावे'],
    ['Behind the scenes at our clinic', 'Meet our team'],
  ];
  for (const [a, b] of same) test(`similar: ${a} / ${b}`, () => assert.ok(topicSimilarity(a, b) >= SIMILARITY_THRESHOLD, String(topicSimilarity(a, b))));
  for (const [a, b] of different) test(`different: ${a} / ${b}`, () => assert.ok(topicSimilarity(a, b) < SIMILARITY_THRESHOLD, String(topicSimilarity(a, b))));

  test('pairs across the rows and against last month', () => {
    const rows = [{ slot: 0, topic: 'Meta descriptions that earn clicks' }, { slot: 1, topic: 'How to reply to bad reviews' }, { slot: 2, topic: 'Write a meta description that gets clicks' }];
    const pairs = findSimilarTopics(rows, [{ topic: 'Replying to bad reviews politely', date: '2027-01-12' }]);
    assert.deepEqual(pairs.map((p) => [p.slot, p.otherSlot, p.priorDate]), [[1, null, '2027-01-12'], [2, 0, null]]);
  });
});

describe('claim words', () => {
  test('unsupported absolute words are found; the facts can support them', () => {
    assert.deepEqual(unsupportedClaims('The best way to get the most clicks, guaranteed', ''), ['most', 'guaranteed', 'best']);
    assert.deepEqual(unsupportedClaims('We are #1 in Nashik', ''), ['#1']);
    assert.deepEqual(unsupportedClaims('Every business needs this', ''), ['every']);
    assert.deepEqual(unsupportedClaims('Voted best clinic in Nashik', 'Voted best clinic in Nashik 2025'), []);
    assert.deepEqual(unsupportedClaims('3 parts of a Google result', ''), []);
    assert.deepEqual(unsupportedClaims('Room 1 and #12 tips', ''), []);
  });
});
