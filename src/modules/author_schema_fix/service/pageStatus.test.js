import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { describePlan, pageStatusOf, jobErrorOf } from './fixPlanService.js';

/**
 * Pure: the ONE per-page status (pageStatusOf) that the fix card's badge, the agent's fix-cards heading and the agent's
 * chat answer all read. Plans are raw stored documents, so old records are covered too (computed on read).
 */

const ARTICLE = 'https://naxonify.com/post/#article';
const NOT_AN_ARTICLE = { key: 'article_schema', status: 'not_applicable', reasons: ['Not an article page: Article schema does not apply.'], ops: [] };
const ARTICLE_FIX = {
  key: 'article_schema', status: 'auto_fix', reasons: ['The Article has no author.'],
  ops: [{ op: 'schema_evidence.update', entity: 'article', node_id: ARTICLE, match: 'id', fields: { author: { '@id': 'https://naxonify.com/#/schema/person/1' } } }],
};
const plan = (over) => ({ _id: '6b1f8054b4c81365ddc30598', status: 'previewed', issues: [], results: [], job: { kind: 'preview', state: 'done' }, ...over });
const statusOf = (over) => describePlan(plan(over));

describe('pageStatusOf: one status per page', () => {
  test('a page that was never previewed is pending (not checked yet)', () => {
    assert.deepEqual(pageStatusOf(null), { pageStatus: 'pending', pageStatusReason: null, changeCount: 0 });
  });

  test('non-article page: an old "previewed" plan with nothing to write is no_changes with the reason, never ready', () => {
    const s = statusOf({ issues: [NOT_AN_ARTICLE] });
    assert.equal(s.status, 'previewed', 'the stored plan status is unchanged');
    assert.equal(s.pageStatus, 'no_changes');
    assert.equal(s.changeCount, 0);
    assert.match(s.pageStatusReason, /Not an article page/);
  });

  test('a page with a concrete proposed change is ready (also when it waits for approval)', () => {
    for (const status of ['previewed', 'awaiting_approval', 'approved']) {
      const s = statusOf({ status, issues: [ARTICLE_FIX, NOT_AN_ARTICLE] });
      assert.deepEqual([s.pageStatus, s.changeCount], ['ready', 1], status);
    }
  });

  test('nothing Odito can write but the owner must add details or act: needs_input, not no_changes', () => {
    const s = statusOf({ issues: [{ key: 'author_name_bio', status: 'needs_input', reasons: ['The author has no real name.'], ops: [{ op: 'author_meta.request', fields: ['display_name'] }] }] });
    assert.deepEqual([s.pageStatus, s.pageStatusReason], ['needs_input', 'The author has no real name.']);
  });

  test('only a manual step in WordPress / the theme: manual, never "Needs your input"', () => {
    const s = statusOf({ issues: [{ key: 'multiple_h1_tags', status: 'manual_required', reasons: ['Several H1s come from the theme template.'], ops: [{ op: 'manual.instruction', code: 'theme_header_h1' }] }] });
    assert.deepEqual([s.pageStatus, s.pageStatusReason], ['manual', 'Several H1s come from the theme template.']);
    const mixed = statusOf({ issues: [
      { key: 'multiple_h1_tags', status: 'manual_required', reasons: ['x'], ops: [{ op: 'manual.instruction' }] },
      { key: 'author_name_bio', status: 'needs_input', reasons: ['The author has no real name.'], ops: [{ op: 'author_meta.request', fields: ['display_name'] }] },
    ] });
    assert.equal(mixed.pageStatus, 'needs_input', 'details the owner can give in the card come first');
  });

  test('a write whose verification failed was rolled back: rolled_back', () => {
    const s = statusOf({ status: 'rolled_back', issues: [ARTICLE_FIX], results: [{ issueKey: 'article_schema', status: 'rolled_back', autoRolledBack: true }] });
    assert.equal(s.pageStatus, 'rolled_back');
  });

  test('the lifecycle states map one to one', () => {
    const cases = [
      [{ status: 'planning', job: { kind: 'preview', state: 'running', startedAt: new Date() } }, 'checking'],
      [{ status: 'preview_failed', job: { kind: 'preview', state: 'failed', error: { code: 'WORKER_UNAVAILABLE', message: 'Not answering.' } } }, 'failed'],
      [{ status: 'applying' }, 'applying'],
      [{ status: 'verifying' }, 'applying'],
      [{ status: 'verified' }, 'applied_verified'],
      [{ status: 'partially_verified' }, 'applied_verified'],
      [{ status: 'needs_review' }, 'needs_review'],
      [{ status: 'failed' }, 'failed'],
      [{ status: 'superseded' }, 'pending'],
    ];
    for (const [over, expected] of cases) assert.equal(statusOf({ issues: [ARTICLE_FIX], ...over }).pageStatus, expected, over.status);
    assert.equal(statusOf({ status: 'preview_failed', job: { kind: 'preview', state: 'failed', error: { code: 'X', message: 'Not answering.' } } }).pageStatusReason, 'Not answering.');
  });
});

describe('jobErrorOf: the page analysis worker', () => {
  test('a worker that does not answer is named plainly, never "something went wrong", and hides internal hosts', () => {
    const e = Object.assign(new Error('Page analysis failed: connect ECONNREFUSED 127.0.0.1:8000'), { name: 'PageStructureError', code: 'WORKER_UNAVAILABLE' });
    const out = jobErrorOf(e);
    assert.equal(out.code, 'WORKER_UNAVAILABLE');
    assert.match(out.message, /page analysis service is not answering/);
    assert.doesNotMatch(out.message, /127\.0\.0\.1/);
  });
});
