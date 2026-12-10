/**
 * The design pipeline USES the calendar's design plan (2026-12-09): the planned scene + style become the picture, the old "one literal
 * scene" / "single simple subject" rules do not override them, a carousel builds each slide from its planned scene, and the planned
 * template / accent words reach the poster layouts. Mocked AI; no database.
 */
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { approvedText, approvedDirection, slideScene } from '../approvedInputs.js';
import { plannedSceneFor, planCarousel } from './carousel.js';
import { setBriefProviderOverride } from './creativeBrief.js';
import { posterize, posterFamilyAt } from './conceptPipeline.js';
import { accentSplit } from './posterConfig.js';

const SCENE = { object: 'a 3D search result card', action: 'slides down a stack of results as a clock hand sweeps behind it', setting: 'on a glowing brand-blue backdrop' };
const SLIDES = [
  SCENE,
  { object: 'a page title bar', action: 'lights up under a magnifying glass', setting: 'on a 3D browser window' },
  { object: 'a broken chain link', action: 'snaps back together between two page cards', setting: 'over a brand-blue grid' },
  { object: 'a stopwatch', action: 'spins as a loading bar fills', setting: 'above a floating web page' },
  { object: 'a calendar card', action: 'flips to next month as a search card rises', setting: 'on a glowing shelf' },
];
const approval = (design) => ({
  _id: 'a1', printedKey: 'k',
  inputs: { format: 'carousel', coverText: 'Search results change over time', slideTexts: ['Check page titles', 'Fix broken links', 'Speed up slow pages'], ctaText: 'Book a free audit', creativeDirection: 'Clean single image, off-white background', topic: 'Why rankings move', design },
});
const DESIGN = { template: 'A', scene: SCENE, pictureStyle: '3d_render', accentWords: ['over time'], callouts: [], badge: '', subline: '', slideScenes: SLIDES };

let savedFlag;
beforeEach(() => { savedFlag = process.env.SOCIAL_AI_POSTER_LAYOUTS; process.env.SOCIAL_AI_POSTER_LAYOUTS = 'true'; });
afterEach(() => { setBriefProviderOverride(null); if (savedFlag === undefined) delete process.env.SOCIAL_AI_POSTER_LAYOUTS; else process.env.SOCIAL_AI_POSTER_LAYOUTS = savedFlag; });

describe('approvedDirection reads the scene and style', () => {
  test('a planned scene is the picture; the old one-literal-scene rule and the free "off-white" text do not apply', () => {
    const text = approvedText(approval(DESIGN));
    const dir = approvedDirection(text);
    assert.match(dir, /PLANNED PICTURE .*a 3D search result card - slides down a stack/);
    assert.match(dir, /glossy 3D render/);
    assert.match(dir, /brand colours/);
    assert.match(dir, /screens and cards are fine when they show no readable text/i);
    assert.doesNotMatch(dir, /ONE literal scene/);
    assert.doesNotMatch(dir, /off-white/);
  });

  test('an older approval (no design) keeps the old behaviour', () => {
    const dir = approvedDirection(approvedText(approval(undefined)));
    assert.match(dir, /ONE literal scene/);
  });

  test('slide scenes: cover, each point, last slide', () => {
    const text = approvedText(approval(DESIGN));
    assert.deepEqual(slideScene(text, 'hook'), SLIDES[0]);
    assert.deepEqual(slideScene(text, 'p2'), SLIDES[2]);
    assert.deepEqual(slideScene(text, 'cta'), SLIDES[4]);
  });
});

describe('carousel: each slide is built from its planned scene', () => {
  const points = [{ number: 1, text: 'Check page titles' }, { number: 2, text: 'Fix broken links' }, { number: 3, text: 'Speed up slow pages' }];
  test('plannedSceneFor maps cover / points / last slide, and ignores a plan whose count does not match', () => {
    const approved = approvedText(approval(DESIGN));
    assert.deepEqual(plannedSceneFor(approved, points, 'hook'), SLIDES[0]);
    assert.deepEqual(plannedSceneFor(approved, points, 'point', 3), SLIDES[3]);
    assert.deepEqual(plannedSceneFor(approved, points, 'cta'), SLIDES[4]);
    assert.equal(plannedSceneFor(approved, points.slice(0, 2), 'hook'), null);
  });

  test('the planning prompt carries the planned pictures and lifts the "single simple subject" rule', async () => {
    const seen = [];
    setBriefProviderOverride({ generateStructured: async (req) => { seen.push(req.user); throw Object.assign(new Error('stop'), { code: 'TEST_STOP' }); } });
    await assert.rejects(planCarousel({ caption: 'Search results change over time.\n\n1. Check page titles\n2. Fix broken links\n3. Speed up slow pages', points, platform: 'instagram', brand: {}, facts: '', approved: approvedText(approval(DESIGN)) }));
    assert.match(seen[0], /<planned_pictures style="polished glossy 3D render"/);
    assert.match(seen[0], /point 2: a broken chain link - snaps back together/);
    assert.match(seen[0], /last slide: a calendar card/);
    assert.match(seen[0], /override any rule about a single simple subject/);
  });
});

describe('poster layouts follow the planned template and accent words', () => {
  const concept = { big_idea: 'a search card', hook_headline: 'Search results change over time', subline: '', cta: '', layout: 'full_bleed_bottom' };
  test('template C keeps the classic design; A / B pick the family', () => {
    const approvedC = approvedText(approval({ ...DESIGN, template: 'C' }));
    assert.equal(posterize(concept, { input: { caption: 'x', approved: approvedC } }), concept);
    const approvedB = approvedText(approval({ ...DESIGN, template: 'B' }));
    assert.equal(posterize(concept, { input: { caption: 'x', approved: approvedB } }).poster.family, 'B');
    assert.equal(posterFamilyAt({ approved: approvedB }, 0), 'B');
    assert.equal(posterFamilyAt({ approved: approvedB }, 1), 'A');
  });
  test('the planned accent word is the one highlighted', () => {
    assert.equal(accentSplit('Search results change over time', ['over time']).accent, 'over time');
    assert.equal(accentSplit('Search results change over time', ['rankings']).accent !== 'rankings', true);
  });
});
