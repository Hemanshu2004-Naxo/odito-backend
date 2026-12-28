import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToolRegistry } from '../registry.js';
import { createDraftTools, validateReplyText, MAX_REPLY_BYTES } from './draftTools.js';
import { forbiddenFieldsCheck, createSchemaCheck, createUrlCheck, createRunCapCheck, createLimitsCheck } from '../validation.js';
import { wrapSiteText, isWrapped } from '../siteText.js';

// No database and no Google: recording fakes for the review lookup and the draft store.
const zero = { callsInRun: async () => 0, proposalsSince: async () => 0, userCallsSince: async () => 0 };
const REVIEW_ID = '65c000000000000000000001';
const ctx = (bp = true) => Object.freeze({
  projectId: '64b00000000000000000000a',
  userId: '64a00000000000000000000a',
  runId: '64c00000000000000000000c',
  project: Object.freeze({ id: '64b00000000000000000000a', mainUrl: 'https://shop.example', industry: null }),
  plan: Object.freeze({ id: null }),
  connections: Object.freeze({
    wordpress: Object.freeze({ connected: false, bridgeInstalled: false, bridgeVersion: null }),
    searchConsole: Object.freeze({ connected: false, siteUrl: null }),
    businessProfile: Object.freeze({ connected: bp }),
  }),
});
const REVIEW = { _id: REVIEW_ID, google_review_id: 'AbC-123_x', business_location_id: 'locations/1', is_deleted: false, reply: { comment: null } };

function registry({ review = REVIEW, locationId = 'locations/1', proposalsSince = async () => 0 } = {}) {
  const calls = { saveDraft: [], findReview: [] };
  const tools = createDraftTools({
    businessLocationId: async () => locationId,
    findReview: async (q) => { calls.findReview.push(q); return review; },
    saveDraft: async (args) => { calls.saveDraft.push(args); return { draft: { _id: '66e00000000000000000000e', status: 'draft', text: args.text, revisions: 0 }, created: true }; },
  });
  const reg = createToolRegistry({
    tools,
    policyStore: { getPolicies: async () => new Map() },
    inputChecks: [createRunCapCheck({ counters: zero }), forbiddenFieldsCheck, createSchemaCheck()],
    checks: [createUrlCheck(), createLimitsCheck({ counters: { ...zero, proposalsSince }, getAllowance: () => ({ allowed: true, monthlyToolCalls: null }) })],
    finish: (c, def, r) => wrapSiteText(r, def.siteTextFields),
  });
  return { reg, calls };
}
const parse = (r) => JSON.parse(r.content);
const REASON = 'The reviewer was unhappy about the wait; this apologises and explains.';
const input = (over = {}) => ({ reviewId: REVIEW_ID, text: 'Thank you for your feedback, Jane. We are sorry about the wait.', reason: REASON, ...over });

describe('draft_review_reply', () => {
  test('listed only with a Business Profile connection; kind draft', async () => {
    const { reg } = registry();
    const tools = await reg.listTools(ctx());
    assert.deepEqual(tools.map((t) => [t.name, t.kind]), [['draft_review_reply', 'draft']]);
    assert.deepEqual(await reg.listTools(ctx(false)), []);
    assert.equal((await reg.runTool(ctx(false), 'draft_review_reply', input())).code, 'NOT_AVAILABLE');
  });

  test('saves a draft: trimmed text, reason, run id, review from this project; text returned wrapped', async () => {
    const { reg, calls } = registry();
    const r = await reg.runTool(ctx(), 'draft_review_reply', input({ text: '  Thanks!\r\nSee you soon.  ' }));
    assert.equal(r.code, 'OK');
    assert.deepEqual(calls.findReview, [{ projectId: ctx().projectId, reviewId: REVIEW_ID }]);
    assert.equal(calls.saveDraft.length, 1);
    assert.equal(calls.saveDraft[0].text, 'Thanks!\nSee you soon.');
    assert.equal(calls.saveDraft[0].reason, REASON);
    assert.equal(calls.saveDraft[0].runId, '64c00000000000000000000c');
    const out = parse(r);
    assert.deepEqual(Object.keys(out).sort(), ['created', 'draftId', 'reviewId', 'revisions', 'status', 'text']);
    assert.equal(out.status, 'draft');
    assert.ok(isWrapped(out.text));
  });

  test('refuses a review that already has a reply, and saves nothing', async () => {
    const { reg, calls } = registry({ review: { ...REVIEW, reply: { comment: 'Thanks for visiting!', state: 'APPROVED' } } });
    const r = await reg.runTool(ctx(), 'draft_review_reply', input());
    assert.equal(r.code, 'ALREADY_REPLIED');
    assert.equal(parse(r).error.field, 'reviewId');
    assert.equal(calls.saveDraft.length, 0);
  });

  test('a review of another project, another location, deleted or unknown is TARGET_NOT_FOUND', async () => {
    for (const review of [null, { ...REVIEW, business_location_id: 'locations/2' }, { ...REVIEW, is_deleted: true }]) {
      const { reg, calls } = registry({ review });
      assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input())).code, 'TARGET_NOT_FOUND');
      assert.equal(calls.saveDraft.length, 0);
    }
    const { reg } = registry({ locationId: null });
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input())).code, 'NOT_AVAILABLE');
  });

  test('the human route\'s text rules apply: empty, control characters, over 4096 bytes (multi-byte)', async () => {
    const { reg, calls } = registry();
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input({ text: '   \n  ' }))).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input({ text: 'Hi\u0007there' }))).code, 'INVALID_INPUT');
    const big = await reg.runTool(ctx(), 'draft_review_reply', input({ text: 'é'.repeat(2049) })); // 2049 chars, 4098 bytes
    assert.equal(big.code, 'INVALID_INPUT');
    assert.match(parse(big).error.message, /4096 bytes/);
    assert.equal(calls.saveDraft.length, 0);
  });

  test('schema and forbidden fields: bad reviewId, missing reason, status/approved in input', async () => {
    const { reg, calls } = registry();
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input({ reviewId: 'AbC-123_x' }))).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', { reviewId: REVIEW_ID, text: 'Thanks!' })).code, 'INVALID_INPUT');
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input({ status: 'posted' }))).code, 'FORBIDDEN_FIELD');
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input({ approved: true }))).code, 'FORBIDDEN_FIELD');
    assert.equal(calls.findReview.length + calls.saveDraft.length, 0);
  });

  test('drafts count toward the per-project proposal/draft cap', async () => {
    const { reg, calls } = registry({ proposalsSince: async () => 30 });
    assert.equal((await reg.runTool(ctx(), 'draft_review_reply', input())).code, 'LIMIT_REACHED');
    assert.equal(calls.findReview.length, 0);
  });

  test('validateReplyText matches the human route; MAX_REPLY_BYTES equals the review service\'s', async () => {
    const { MAX_REPLY_BYTES: serviceMax } = await import('../../../../services/google/business_profile/businessProfileReviewService.js');
    assert.equal(MAX_REPLY_BYTES, serviceMax);
    assert.deepEqual(validateReplyText('a'.repeat(4096)), { text: 'a'.repeat(4096) });
    assert.ok(validateReplyText('a'.repeat(4097)).error);
    assert.ok(validateReplyText(42).error);
  });
});

describe('the draft tool can never post', () => {
  // Walks every static and dynamic import reachable from draftTools.js (inside src/) and proves the code that posts a
  // reply to Google (businessProfileReviewService.replyToReview, the reply controller) is not reachable at all.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const SRC = path.resolve(here, '../../../..');
  const IMPORT = /(?:import\s[^'"]*?from\s*|import\s*\(\s*|export\s[^'"]*?from\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
  function reachable(entry) {
    const seen = new Set(); const stack = [entry];
    while (stack.length) {
      const file = stack.pop();
      if (seen.has(file) || !file.startsWith(SRC) || !fs.existsSync(file)) continue;
      seen.add(file);
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(IMPORT)) stack.push(path.resolve(path.dirname(file), m[1]));
    }
    return [...seen].map((f) => path.relative(SRC, f).replace(/\\/g, '/'));
  }

  test('the walker finds what it should (positive control: the reply controller reaches the posting service)', () => {
    const files = reachable(path.join(SRC, 'modules/app_user/controller/businessProfileController.js'));
    assert.ok(files.includes('services/google/business_profile/businessProfileReviewService.js'));
  });

  test('businessProfileReviewService and the reply controller are not in draftTools.js\'s import graph', () => {
    const files = reachable(path.join(here, 'draftTools.js'));
    assert.ok(files.includes('modules/agent/tools/definitions/draftTools.js'));
    assert.ok(files.includes('modules/agent/model/ReviewReplyDraft.js'), 'the walker follows dynamic imports');
    for (const forbidden of ['services/google/business_profile/businessProfileReviewService.js', 'modules/app_user/controller/businessProfileController.js']) {
      assert.ok(!files.includes(forbidden), `${forbidden} must not be reachable`);
    }
    assert.ok(!files.some((f) => /replyToReview/i.test(fs.readFileSync(path.join(SRC, f), 'utf8'))), 'no reachable file even mentions replyToReview');
  });
});
