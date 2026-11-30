import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canAutoApprove } from './approvalPolicy.js';
import { toPublicChange } from '../controller/agentChangeController.js';
import { TOOL_POLICY_MODES } from '../model/AgentToolPolicy.js';

const now = new Date('2026-11-25T12:00:00Z');
const change = (over = {}) => ({ status: 'proposed', expiresAt: new Date('2026-12-01T00:00:00Z'), review: { humanRequired: false, note: null }, ...over });

test('canAutoApprove is false whenever review.humanRequired is true', () => {
  assert.equal(canAutoApprove(change({ review: { humanRequired: true, note: 'Medical content' } }), { now }), false);
  assert.equal(canAutoApprove(change(), { now }), true);
});

test('canAutoApprove is false for anything not open, expired or missing', () => {
  for (const status of ['approved', 'executing', 'executed', 'rejected', 'expired', 'failed']) assert.equal(canAutoApprove(change({ status }), { now }), false, status);
  assert.equal(canAutoApprove(change({ expiresAt: new Date('2026-11-25T11:59:59Z') }), { now }), false);
  assert.equal(canAutoApprove(null), false);
  assert.equal(canAutoApprove(undefined), false);
});

test('no auto path exists in v1: "auto" is not a storable tool policy', () => {
  assert.deepEqual([...TOOL_POLICY_MODES], ['ask', 'never']);
});

test('the approval card data (API shape) carries reason, review.humanRequired and review.note', () => {
  const card = toPublicChange({
    _id: '65d00000000000000000000d', projectId: '64b00000000000000000000a', runId: null, tool: 'faq_schema',
    target: { type: 'page', id: 42, url: 'https://shop.example/faq', field: 'faq_schema' },
    before: null, after: [{ question: 'Q?', answer: 'A.' }], status: 'proposed', fingerprint: 'f',
    proposedBy: { kind: 'agent' }, reason: 'Adds FAQ rich results.',
    review: { humanRequired: true, note: 'Medical content: a qualified person must check every answer before approving.' },
    lease: { holder: 'internal' }, openKey: 'internal',
  });
  assert.equal(card.reason, 'Adds FAQ rich results.');
  assert.deepEqual(card.review, { humanRequired: true, note: 'Medical content: a qualified person must check every answer before approving.' });
  assert.ok(!('lease' in card) && !('openKey' in card));
  // A change stored before the field existed reads as "no human review required", never undefined.
  assert.deepEqual(toPublicChange({ _id: 'x', target: {}, proposedBy: {} }).review, { humanRequired: false, note: null });
});
