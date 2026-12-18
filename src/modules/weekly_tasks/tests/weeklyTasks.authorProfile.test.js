import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { diyAuthorProfileRule, CATALOG_ID } from '../rules/diyAuthorProfile.js';
import { RULES } from '../rules/index.js';
import { normalizeUrlKey } from '../rules/urlKey.js';
import { templateExplanation } from '../service/explanations.js';
import { buildAgentMessage } from '../service/agentHandoff.js';
import { verifyTask } from '../service/verifier.js';
import { loadContext } from '../service/contextLoader.js';
import { factsFor } from '../llm/weeklyLlmService.js';
import { weeklyConfig } from '../config.js';

const NOW = new Date('2026-12-11T10:00:00Z');
const HOST = 'https://www.blog.example';
const page = (p) => `${HOST}${p}`;
const DAY = 24 * 60 * 60 * 1000;

function ctx(over = {}) {
  return {
    now: NOW, config: { freshness: { crawlDays: 14 } },
    project: { id: 'p1', mainUrl: `${HOST}/` }, homeKey: normalizeUrlKey(`${HOST}/`),
    crawl: { at: new Date(NOW.getTime() - DAY), ageDays: 1, used: true },
    authorIssues: [], authorFixNeeds: [], wordpress: { connected: true },
    ...over,
  };
}

describe('DIY-AUTHOR-PROFILE rule', () => {
  test('registered in the rule list', () => {
    assert.ok(RULES.some((r) => r.id === CATALOG_ID));
  });

  test('nothing missing -> no task', () => {
    assert.deepEqual(diyAuthorProfileRule(ctx()).candidates, []);
  });

  test('crawl findings: one site-level DIY task for the posts, without guessing which fields are missing', () => {
    const out = diyAuthorProfileRule(ctx({ authorIssues: [
      { issueCode: 'author_name_bio', pageUrl: page('/post-a/') }, { issueCode: 'author_photo', pageUrl: page('/post-a/') },
      { issueCode: 'author_photo', pageUrl: page('/post-b/') }, { issueCode: 'heading_hierarchy_skipped', pageUrl: page('/post-c/') },
    ] }));
    assert.equal(out.candidates.length, 1);
    const c = out.candidates[0];
    assert.equal(c.type, 'diy');
    assert.equal(c.dedupeKey, `${CATALOG_ID}:${normalizeUrlKey(`${HOST}/`)}`);
    assert.deepEqual(c.targets.map((t) => t.url), [page('/post-a/'), page('/post-b/')]);
    assert.deepEqual(c.evidence.values.pages[0].issueCodes, ['author_name_bio', 'author_photo']);
    assert.deepEqual(c.evidence.values.missingFields, []);
    assert.equal(c.manualFallback, false);
    assert.equal(c.evidence.sources[0].collection, 'seo_page_issues');
  });

  test('a stale crawl is not used; a recent "needs your input" plan still is, and names the fields', () => {
    const stale = { at: new Date(NOW.getTime() - 30 * DAY), ageDays: 30, used: false };
    assert.deepEqual(diyAuthorProfileRule(ctx({ crawl: stale, authorIssues: [{ issueCode: 'author_name_bio', pageUrl: page('/a/') }] })).candidates, []);
    const out = diyAuthorProfileRule(ctx({ crawl: stale, authorFixNeeds: [{ pageUrl: page('/a/'), fields: ['bio', 'display_name', 'avatar'], at: new Date(NOW.getTime() - 2 * DAY) }] }));
    assert.deepEqual(out.candidates[0].evidence.values.missingFields, ['display_name', 'bio', 'avatar']);
    assert.equal(out.candidates[0].evidence.sources[0].collection, 'author_schema_fix_plans');
    // older than the crawl window -> ignored
    assert.deepEqual(diyAuthorProfileRule(ctx({ crawl: stale, authorFixNeeds: [{ pageUrl: page('/a/'), fields: ['bio'], at: new Date(NOW.getTime() - 20 * DAY) }] })).candidates, []);
  });

  test('at most 10 posts per task, plan-backed pages first; no WordPress -> manual steps', () => {
    const issues = Array.from({ length: 14 }, (_, i) => ({ issueCode: 'author_name_bio', pageUrl: page(`/p${String(i).padStart(2, '0')}/`) }));
    const out = diyAuthorProfileRule(ctx({ wordpress: { connected: false }, authorIssues: issues, authorFixNeeds: [{ pageUrl: page('/p13/'), fields: ['bio'], at: NOW }] }));
    const c = out.candidates[0];
    assert.equal(c.targets.length, 10);
    assert.equal(c.targets[0].url, page('/p13/'));
    assert.equal(c.evidence.values.pageCount, 14);
    assert.equal(c.manualFallback, true);
  });
});

describe('DIY-AUTHOR-PROFILE text', () => {
  const task = (values) => ({ catalogId: CATALOG_ID, type: 'diy', targets: (values.pages || []).map((p) => ({ kind: 'page', url: p.url })), evidence: { values } });

  test('explanation: plain words from the evidence only; steps follow the WordPress connection', () => {
    const connected = templateExplanation(task({ pages: [{ url: page('/a/') }, { url: page('/b/') }], pageCount: 2, missingFields: ['display_name', 'bio'], wordpressConnected: true }));
    assert.equal(connected.title, 'Complete your author profile');
    assert.match(connected.why, /2 posts/);
    assert.match(connected.why, /real name, short bio/);
    assert.match(connected.why, /never invents/);
    assert.match(connected.steps.join(' '), /Complete your author profile/);
    const manual = templateExplanation(task({ pages: [{ url: page('/a/') }], pageCount: 1, missingFields: [], wordpressConnected: false }));
    assert.match(manual.why, /1 post /);
    assert.match(manual.why, /no clear author name, bio or photo/);
    assert.match(manual.steps[0], /Users → Profile/);
  });

  test('agent message and LLM facts', () => {
    const t = task({ pages: [{ url: page('/a/'), issueCodes: ['author_name_bio'] }], pageCount: 1, missingFields: ['bio'], wordpressConnected: true });
    assert.match(buildAgentMessage(t), /^My site audit found a post with no clear author name, bio or photo\. .*Don't invent any details/);
    const f = factsFor(t);
    assert.equal(f.pages[0].issue, 'author_name_bio');
    assert.deepEqual(f.missingFields, ['bio']);
    assert.equal(f.pageCount, 1);
  });
});

// ── loader + verifier on a THROWAWAY local MongoDB (random name, dropped at the end) ─────────────────────────────
dotenv.config();
const DB_NAME = `odito_weekly_author_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
    if (!/localhost|127\.0\.0\.1/.test(uri)) throw new Error('not local');
    await mongoose.connect(uri, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');

describe('DIY-AUTHOR-PROFILE data', () => {
  const P = new mongoose.Types.ObjectId();
  const T = new mongoose.Types.ObjectId();

  test('loader: open author findings of a fresh crawl, and only the NEWEST plan of each page counts', async (t) => {
    if (skip(t)) return;
    const db = mongoose.connection.db;
    await db.collection('seoprojects').insertOne({ _id: P, main_url: `${HOST}/`, project_name: 'Blog' });
    await db.collection('audit_runs').insertOne({ projectId: P, completedAt: new Date(NOW.getTime() - DAY) });
    await db.collection('seo_page_issues').insertMany([
      { projectId: P, status: 'open', issue_code: 'author_name_bio', page_url: page('/a/') },
      { projectId: P, status: 'fixed', issue_code: 'author_photo', page_url: page('/b/') },
    ]);
    const plan = (pageUrl, createdAt, needs) => ({
      projectId: P, taskId: T, pageUrl, createdAt, status: 'previewed',
      issues: [{ key: 'author_name_bio', status: needs ? 'needs_input' : 'pass', ops: needs ? [{ op: 'author_meta.request', fields: ['bio'] }] : [] }],
    });
    await db.collection('author_schema_fix_plans').insertMany([
      plan(page('/c/'), new Date(NOW.getTime() - 3 * DAY), true),
      plan(page('/d/'), new Date(NOW.getTime() - 3 * DAY), true),
      plan(page('/d/'), new Date(NOW.getTime() - 1 * DAY), false), // the owner completed the profile since
      { ...plan(page('/e/'), new Date(NOW.getTime() - DAY), true), status: 'superseded' },
    ]);
    const c = await loadContext(P, { db, now: NOW, config: weeklyConfig({}) });
    assert.deepEqual(c.authorIssues, [{ issueCode: 'author_name_bio', pageUrl: page('/a/') }]);
    assert.deepEqual(c.authorFixNeeds.map((n) => [n.pageUrl, n.fields]), [[page('/c/'), ['bio']]]);
    const out = diyAuthorProfileRule(c);
    assert.deepEqual(out.candidates[0].targets.map((x) => x.url).sort(), [page('/a/'), page('/c/')]);
  });

  test('verifier: pending until a newer crawl; verified when it no longer reports the findings; not fixed after Mark done', async (t) => {
    if (skip(t)) return;
    const db = mongoose.connection.db;
    const Q = new mongoose.Types.ObjectId();
    const detected = new Date(NOW.getTime() - 2 * DAY);
    const task = { projectId: Q, catalogId: CATALOG_ID, targets: [{ kind: 'page', url: page('/a/') }, { kind: 'page', url: page('/b/') }], evidence: { sources: [{ at: detected }] }, createdAt: detected, userMarkedDoneAt: null };
    await db.collection('audit_runs').insertOne({ projectId: Q, completedAt: detected });
    assert.equal(await verifyTask(task, { db, now: NOW }), null);
    assert.equal((await verifyTask({ ...task, userMarkedDoneAt: NOW }, { db, now: NOW })).status, 'pending');
    await db.collection('audit_runs').insertOne({ projectId: Q, completedAt: new Date(NOW.getTime() - DAY) });
    await db.collection('seo_page_issues').insertOne({ projectId: Q, status: 'open', issue_code: 'author_photo', page_url: page('/b') });
    const half = await verifyTask({ ...task, userMarkedDoneAt: NOW }, { db, now: NOW });
    assert.equal(half.status, 'not_fixed');
    assert.equal(half.method, 'crawl_issue');
    await db.collection('seo_page_issues').updateMany({ projectId: Q }, { $set: { status: 'fixed' } });
    const done = await verifyTask(task, { db, now: NOW });
    assert.equal(done.status, 'verified');
  });
});
