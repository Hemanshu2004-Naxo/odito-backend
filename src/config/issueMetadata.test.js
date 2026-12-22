import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ISSUE_METADATA, resolveIssueDifficulty, resolveIssueRecommendation } from './issueMetadata.js';

const RULES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../python_workers/scraper/workers/seo/page_analysis/rules/categories');

/** Every `rule_id = "..."` the Python page-analysis rules declare (= the issue_code values stored in seo_page_issues). */
function pythonRuleIds() {
  const ids = new Set();
  for (const file of fs.readdirSync(RULES_DIR)) {
    if (!file.endsWith('.py')) continue;
    for (const m of fs.readFileSync(path.join(RULES_DIR, file), 'utf8').matchAll(/rule_id\s*=\s*["']([^"']+)["']/g)) ids.add(m[1]);
  }
  return ids;
}

describe('ISSUE_METADATA keys', () => {
  test('every key is a real Python rule_id (a key no rule emits never matches anything)', { skip: !fs.existsSync(RULES_DIR) && 'python_workers not next to the backend' }, () => {
    const ids = pythonRuleIds();
    assert.ok(ids.size > 50, `only ${ids.size} rule ids found: the scan is broken`);
    const unknown = Object.keys(ISSUE_METADATA).filter((k) => !ids.has(k));
    assert.deepEqual(unknown, []);
  });

  test('keys are lowercase snake_case, like the stored issue codes', () => {
    for (const key of Object.keys(ISSUE_METADATA)) assert.match(key, /^[a-z0-9_]+$/, key);
  });
});

describe('resolveIssueDifficulty', () => {
  test('a curated entry wins over severity: a high-severity short title is an easy fix', () => {
    assert.equal(resolveIssueDifficulty({ issue_code: 'title_too_short', severity: 'high' }), 'easy');
    assert.equal(resolveIssueDifficulty({ issue_code: 'multiple_h1_tags', severity: 'high' }), 'easy');
    assert.equal(resolveIssueDifficulty({ issue_code: 'canonical_tag_errors', severity: 'high' }), 'medium');
    assert.equal(resolveIssueDifficulty({ issue_code: 'thin_content', severity: 'low' }), 'hard');
  });

  test('the lookup is case-insensitive', () => {
    assert.equal(resolveIssueDifficulty({ issue_code: 'TITLE_TOO_SHORT', severity: 'high' }), 'easy');
  });

  test('an uncurated code falls back to severity, then to the default', () => {
    assert.equal(resolveIssueDifficulty({ issue_code: 'invalid_schema_type', severity: 'high' }), 'hard');
    assert.equal(resolveIssueDifficulty({ issue_code: 'invalid_schema_type', severity: 'low' }), 'easy');
    assert.equal(resolveIssueDifficulty({ severity: 'none' }), 'easy');
    assert.equal(resolveIssueDifficulty({}), 'medium');
    assert.equal(resolveIssueDifficulty({ issue_code: 42, severity: 'medium' }), 'medium');
  });
});

describe('resolveIssueRecommendation', () => {
  test('null until entries carry a recommendation, for any input', () => {
    assert.equal(resolveIssueRecommendation('title_too_short'), null);
    assert.equal(resolveIssueRecommendation('TITLE_TOO_SHORT'), null);
    assert.equal(resolveIssueRecommendation(undefined), null);
  });
});
