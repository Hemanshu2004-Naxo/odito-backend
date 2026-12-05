// Pure tests for the PageSpeed status payload (no DB).
// Run: node --test src/modules/pagespeed/tests/pagespeedStatus.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPageSpeedStatus } from '../controller/pagespeedController.js';

const job = { _id: 'job1' };

test('first scan in flight (no saved doc, active job) reads as running', () => {
  const s = buildPageSpeedStatus(null, job);
  assert.equal(s.scan_status, 'running');
  assert.equal(s.is_running, true);
  assert.equal(s.job_id, 'job1');
});

test('no saved doc and no active job reads as no_data', () => {
  const s = buildPageSpeedStatus(null, null);
  assert.equal(s.scan_status, 'no_data');
  assert.equal(s.is_running, undefined);
});

test('saved doc with no active job reports the saved status', () => {
  const doc = { scan_status: 'partial_success', mobile_status: 'failed', desktop_status: 'completed', mobile_error: 'Timeout after 120s', job_id: 'old' };
  const s = buildPageSpeedStatus(doc, null);
  assert.equal(s.scan_status, 'partial_success');
  assert.equal(s.is_running, false);
  assert.equal(s.mobile_error, 'Timeout after 120s');
  assert.equal(s.job_id, 'old');
});

test('saved doc with an active re-test reads as running with the new job id', () => {
  const s = buildPageSpeedStatus({ scan_status: 'completed', job_id: 'old' }, job);
  assert.equal(s.scan_status, 'running');
  assert.equal(s.is_running, true);
  assert.equal(s.job_id, 'job1');
});

test('saved doc without scan_status defaults to completed', () => {
  assert.equal(buildPageSpeedStatus({}, null).scan_status, 'completed');
});
