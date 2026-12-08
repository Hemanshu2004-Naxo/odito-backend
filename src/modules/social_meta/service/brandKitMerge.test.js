import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeLines, legacyText, mergedText, mergedBrandText, isSaved } from './brandKitMerge.js';
import { buildProfileData, computeProfileGaps, hashProfileData } from './aiStrategy/profileSnapshot.js';
import { buildUserPrompt as strategyPrompt } from './aiStrategy/socialAIStrategyPromptBuilder.js';
import { buildUserPrompt as contentPrompt } from './aiContent/socialContentPromptBuilder.js';
import { buildUserPrompt as calendarPrompt } from './calendar/calendarPromptBuilder.js';

const legacy = () => ({
  toneOfVoice: { primary: 'Warm', secondary: ['Calm', 'reassuring'] },
  uniqueSellingPoints: ['Open late', 'Free parking'],
  additionalInstructions: 'No emojis',
  brand: {
    voice: 'Like a trusted friend', personality: ['calm', 'Caring'], keyMessages: ['Open late', 'Gentle care for kids'],
    preferredWords: ['gentle', 'family'], additionalInstructions: 'Always mention the free check-up',
    voiceNotes: null, whyChooseUs: null, aiNotes: null,
  },
});

const f = (value, source = 'google_business_profile') => ({ value, source, lastUpdated: null });
const NA = { value: null, source: 'unavailable', lastUpdated: null };
/** A resolved profile as the resolver builds it from an editable profile. */
const resolved = (editable) => ({
  business: {
    name: f('Acme Dental'), description: f('Family dentistry.'), category: f('Dentist'), secondaryCategories: NA, website: NA, language: NA,
    location: { address: NA, city: f('Pune'), region: NA, country: NA, place: f('Pune') }, serviceArea: NA, rating: NA, reviewCount: NA, businessModel: NA,
  },
  media: { logo: NA },
  strategy: {
    audience: { primary: 'Families', secondary: [] }, toneOfVoice: editable.toneOfVoice, goals: [], uniqueSellingPoints: editable.uniqueSellingPoints,
    offers: [], competitors: [], contentPillars: [], prohibitedPhrases: [], additionalInstructions: editable.additionalInstructions,
  },
  brand: { primaryColor: null, secondaryColor: null, accentColor: null, fontHeading: null, fontBody: null, ...editable.brand },
  social: {}, meta: {}, services: [], products: [],
});
const prompts = (data) => [
  strategyPrompt({ snapshotData: data }),
  contentPrompt({ snapshotData: data, strategy: {}, platform: 'facebook', pillar: { name: 'Tips', description: '' }, objective: 'awareness' }),
  calendarPrompt({ snapshotData: data, strategy: {}, config: {}, slots: [], progress: {}, catalog: {} }),
];
const count = (text, needle) => text.split(needle).length - 1;

describe('brandKitMerge — showing the old values in the new fields', () => {
  test('1: lines are combined in order with blanks and repeats (any case) removed, and nothing is cut', () => {
    assert.deepEqual(dedupeLines([' a ', '', 'A', 'b\nc', 'B']), ['a', 'b', 'c']);
    const long = 'x'.repeat(1900);
    assert.equal(legacyText('aiNotes', { additionalInstructions: long, brand: {} }), long);
  });

  test('2: each merged field combines exactly the old fields it replaces, without duplicates', () => {
    const e = legacy();
    assert.equal(legacyText('voiceNotes', e), 'Like a trusted friend\nCalm\nreassuring\nCaring');
    assert.equal(legacyText('whyChooseUs', e), 'Open late\nFree parking\nGentle care for kids');
    assert.equal(legacyText('aiNotes', e), 'No emojis\nAlways mention the free check-up\nPreferred words: gentle, family');
  });

  test('3: never saved -> the old values; saved (even empty) -> the saved value only', () => {
    const e = legacy();
    assert.equal(isSaved(e, 'voiceNotes'), false);
    assert.equal(mergedText('voiceNotes', e), legacyText('voiceNotes', e));
    e.brand.voiceNotes = '';
    assert.equal(isSaved(e, 'voiceNotes'), true);
    assert.equal(mergedText('voiceNotes', e), '', 'a cleared field stays cleared: the old values do not come back');
    assert.deepEqual(mergedBrandText(e).voiceNotes, { text: '', saved: true });
    assert.deepEqual(mergedBrandText(legacy()).whyChooseUs, { text: 'Open late\nFree parking\nGentle care for kids', saved: false });
  });
});

describe('brandKitMerge — what the AI receives', () => {
  test('4: never saved -> the snapshot (and its hash) is exactly what it was before the merge existed', () => {
    const e = legacy();
    const data = buildProfileData(resolved(e));
    assert.deepEqual(data.toneOfVoice.secondary, ['Calm', 'reassuring']);
    assert.deepEqual(data.uniqueSellingPoints, ['Open late', 'Free parking']);
    assert.equal(data.additionalInstructions, 'No emojis');
    assert.deepEqual(Object.keys(data.brandKit).sort(), ['instructions', 'keyMessages', 'personality', 'preferredWords', 'voice']);
    // stored null merged fields add nothing, so the hash equals the one built without them
    const { voiceNotes, whyChooseUs, aiNotes, ...before } = e.brand;
    assert.equal(hashProfileData(data), hashProfileData(buildProfileData(resolved({ ...e, brand: before }))));
  });

  test('5: saved -> the merged text is sent ONCE and the old fields are not sent at all', () => {
    const e = legacy();
    Object.assign(e.brand, { voiceNotes: 'Calm and caring\nLike a trusted friend', whyChooseUs: 'Open late\nFree parking', aiNotes: 'No emojis' });
    const data = buildProfileData(resolved(e));
    assert.deepEqual(data.toneOfVoice.secondary, []);
    assert.deepEqual(data.uniqueSellingPoints, []);
    assert.equal(data.additionalInstructions, '');
    assert.deepEqual(Object.keys(data.brandKit).sort(), ['aiNotes', 'voiceNotes', 'whyChooseUs']);
    for (const text of prompts(data)) {
      assert.equal(count(text, 'Open late'), 1, 'a selling point is sent once');
      assert.equal(count(text, 'trusted friend'), 1);
      assert.equal(count(text, 'reassuring'), 0, 'old tone notes are not sent');
      assert.equal(count(text, 'Gentle care for kids'), 0, 'old key messages are not sent');
    }
    assert.ok(prompts(data)[0].includes('why_customers_choose_us: Open late | Free parking'));
    assert.equal(count(prompts(data)[0], 'No emojis'), 1);
  });

  test('6: saved EMPTY -> nothing from the old fields reaches the AI', () => {
    const e = legacy();
    Object.assign(e.brand, { voiceNotes: '', whyChooseUs: '', aiNotes: '' });
    const data = buildProfileData(resolved(e));
    assert.equal(data.brandKit, undefined);
    for (const text of prompts(data)) for (const old of ['trusted friend', 'reassuring', 'Open late', 'Gentle care', 'No emojis', 'free check-up', 'gentle, family']) assert.equal(text.includes(old), false, old);
  });

  test('7: a long merged field is sent whole, line by line (not cut to one bounded value)', () => {
    const e = legacy();
    const lines = Array.from({ length: 12 }, (_, i) => `Reason number ${i + 1} ${'x'.repeat(200)}`);
    e.brand.whyChooseUs = lines.join('\n');
    const text = prompts(buildProfileData(resolved(e)))[0];
    for (const l of lines) assert.ok(text.includes(l), l.slice(0, 20));
  });

  test('8: the "no selling points" gap is not raised once "Why customers choose you" has text', () => {
    const e = legacy();
    Object.assign(e.brand, { whyChooseUs: 'Open late' });
    e.uniqueSellingPoints = [];
    assert.equal(computeProfileGaps(buildProfileData(resolved(e))).some((g) => g.field === 'uniqueSellingPoints'), false);
    e.brand.whyChooseUs = '';
    assert.equal(computeProfileGaps(buildProfileData(resolved(e))).some((g) => g.field === 'uniqueSellingPoints'), true);
  });
});
