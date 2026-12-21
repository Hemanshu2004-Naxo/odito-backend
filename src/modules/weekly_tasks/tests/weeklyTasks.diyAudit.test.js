import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import { diyAltTextRule } from '../rules/diyAltText.js';
import { autoAltRule } from '../rules/autoAlt.js';
import { diyHeadingsRule } from '../rules/diyHeadings.js';
import { diySchemaRule } from '../rules/diySchema.js';
import { RULES } from '../rules/index.js';
import { templateExplanation } from '../service/explanations.js';
import { buildAgentMessage } from '../service/agentHandoff.js';
import { verifyTask } from '../service/verifier.js';
import { factsFor } from '../llm/weeklyLlmService.js';
import { createGenerator } from '../service/generator.js';
import { weeklyConfig } from '../config.js';

// DIY site-audit tasks (DIY-ALT-TEXT / DIY-HEADINGS / DIY-SCHEMA) and the empty-plan explanation.
// Pure parts first; then end to end on a THROWAWAY local MongoDB (random name, dropped at the end). No network, no model.

const HOST = 'https://www.site.example';
const CRAWL_AT = new Date('2026-12-18T07:00:00Z');
const baseCtx = (over = {}) => ({
  now: new Date('2026-12-18T10:00:00Z'),
  project: { id: 'p1', mainUrl: `${HOST}/` },
  homeKey: 'site.example/',
  crawl: { at: CRAWL_AT, ageDays: 0, used: true },
  altIssues: [], headingIssues: [], schemaIssues: [],
  openAltChangeSrcs: new Set(),
  trackedKeywordPages: new Set(),
  ...over,
});
const img = (src, over = {}) => ({ type: 'image_alt', src, imageUrl: src, alt: null, altState: 'missing', resourceKind: 'content_image', inNoscript: false, wpAttachmentId: null, role: null, ariaHidden: false, ...over });

describe('DIY-ALT-TEXT rule', () => {
  test('takes own-host content images AUTO-ALT cannot write, never the ones it can', () => {
    const ctx = baseCtx({
      altIssues: [
        { pageUrl: `${HOST}/about`, snapshot: img(`${HOST}/img/team.png`) },                                            // custom site image -> DIY
        { pageUrl: `${HOST}/about`, snapshot: img(`${HOST}/wp-content/uploads/a.jpg`, { wpAttachmentId: 12, resourceKind: 'wp_media' }) }, // AUTO-ALT's
        { pageUrl: `${HOST}/about`, snapshot: img('https://cdn.other.example/pixel.gif') },                             // third-party host
        { pageUrl: `${HOST}/about`, snapshot: img(`${HOST}/img/line.svg`, { ariaHidden: true }) },                       // decorative evidence
        { pageUrl: `${HOST}/`, snapshot: img(`${HOST}/img/team.png`) },                                                 // same image twice
        { pageUrl: `${HOST}/`, snapshot: img(`${HOST}/img/noscript.png`, { inNoscript: true }) },
        { pageUrl: `${HOST}/`, snapshot: null },
      ],
    });
    const { candidates } = diyAltTextRule(ctx);
    assert.equal(candidates.length, 1);
    const c = candidates[0];
    assert.equal(c.catalogId, 'DIY-ALT-TEXT');
    assert.equal(c.type, 'diy');
    assert.deepEqual(c.targets.map((t) => t.url), [`${HOST}/img/team.png`]);
    assert.equal(c.targets[0].kind, 'image');
    // AUTO-ALT still takes the WordPress one, so the two never overlap.
    const auto = autoAltRule({ ...ctx, wordpress: { connected: true } }).candidates.flatMap((x) => x.targets.map((t) => t.url));
    assert.deepEqual(auto, [`${HOST}/wp-content/uploads/a.jpg`]);
  });

  test('batches of 10, home page first, and nothing when the crawl is stale', () => {
    const altIssues = Array.from({ length: 12 }, (_, i) => ({ pageUrl: i === 11 ? `${HOST}/` : `${HOST}/p${i}`, snapshot: img(`${HOST}/img/${i}.png`) }));
    const { candidates } = diyAltTextRule(baseCtx({ altIssues }));
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].targets.length, 10);
    assert.equal(candidates[0].targets[0].url, `${HOST}/img/11.png`, 'home page image first');
    assert.equal(diyAltTextRule(baseCtx({ altIssues, crawl: { at: CRAWL_AT, ageDays: 30, used: false } })).candidates.length, 0);
  });
});

describe('DIY-HEADINGS / DIY-SCHEMA rules', () => {
  test('headings: grouped per page with the audit numbers', () => {
    const { candidates } = diyHeadingsRule(baseCtx({
      headingIssues: [
        { issueCode: 'multiple_h1_tags', pageUrl: `${HOST}/career`, h1Count: 2, skipped: [] },
        { issueCode: 'heading_hierarchy_skipped', pageUrl: `${HOST}/career`, h1Count: null, skipped: ['from H3 → H5 (H4 missing)'] },
        { issueCode: 'heading_hierarchy_skipped', pageUrl: `${HOST}/`, h1Count: null, skipped: ['from H2 → H4 (H3 missing)'] },
      ],
    }));
    assert.equal(candidates.length, 1);
    const pages = candidates[0].evidence.values.pages;
    assert.equal(pages.length, 2);
    assert.equal(pages[0].url, `${HOST}/`, 'home page first');
    const career = pages.find((p) => p.url.endsWith('/career'));
    assert.deepEqual(career.issueCodes, ['heading_hierarchy_skipped', 'multiple_h1_tags']);
    assert.equal(career.details.multiple_h1_tags.h1Count, 2);
    assert.deepEqual(career.details.heading_hierarchy_skipped.skipped, ['from H3 → H5 (H4 missing)']);
  });

  test('schema: only the four supported findings, never FAQ or review stars', () => {
    const { candidates } = diySchemaRule(baseCtx({
      schemaIssues: [
        { issueCode: 'organization_schema', pageUrl: `${HOST}/contact`, missingFields: ['address'], logoUrl: null },
        { issueCode: 'faq_schema', pageUrl: `${HOST}/faq`, missingFields: [], logoUrl: null },
        { issueCode: 'aggregate_rating_schema', pageUrl: `${HOST}/`, missingFields: [], logoUrl: null },
      ],
    }));
    assert.equal(candidates.length, 1);
    assert.deepEqual(candidates[0].targets.map((t) => t.url), [`${HOST}/contact`]);
    assert.deepEqual(candidates[0].evidence.values.pages[0].details.organization_schema.missingFields, ['address']);
  });

  test('the registry runs all three', () => {
    const ids = RULES.map((r) => r.id);
    for (const id of ['DIY-ALT-TEXT', 'DIY-HEADINGS', 'DIY-SCHEMA']) assert.ok(ids.includes(id), id);
  });
});

describe('texts and handoff', () => {
  const headingTask = { catalogId: 'DIY-HEADINGS', type: 'diy', fix: { platform: null }, targets: [{ kind: 'page', url: `${HOST}/career` }], evidence: { values: { pages: [{ url: `${HOST}/career`, issueCode: 'multiple_h1_tags', issueCodes: ['multiple_h1_tags'], details: { multiple_h1_tags: { h1Count: 2 } } }] } } };
  const schemaTask = { catalogId: 'DIY-SCHEMA', type: 'diy', fix: { platform: 'wordpress' }, targets: [{ kind: 'page', url: `${HOST}/contact` }], evidence: { values: { pages: [{ url: `${HOST}/contact`, issueCode: 'organization_schema', issueCodes: ['organization_schema', 'logo_url_returns_200'], details: { organization_schema: { missingFields: ['address'] }, logo_url_returns_200: { logoUrl: `${HOST}/logo.png` } } }] } } };
  const altTask = { catalogId: 'DIY-ALT-TEXT', type: 'diy', fix: { platform: 'wix' }, targets: [{ kind: 'image', url: `${HOST}/img/team.png`, pageUrl: `${HOST}/about` }], evidence: { values: { images: [{ src: `${HOST}/img/team.png`, pageUrl: `${HOST}/about`, altState: 'missing' }] } } };

  test('template titles and steps follow the evidence and the platform', () => {
    const h = templateExplanation(headingTask);
    assert.equal(h.title, 'Fix the headings of /career');
    assert.match(h.why, /more than one main heading/);
    assert.match(h.steps[0], /website editor/);
    const s = templateExplanation(schemaTask);
    assert.match(s.why, /missing: address/);
    assert.match(s.steps[0], /SEO plugin/);
    const a = templateExplanation(altTask);
    assert.equal(a.title, 'Add alt text to 1 image');
    assert.match(a.steps[0], /Wix editor/);
    for (const e of [h, s, a]) { assert.ok(e.steps.length >= 2 && e.steps.length <= 6); assert.equal(e.source, 'template'); }
  });

  test('AI Agent message lists the targets and never asks it to change anything', () => {
    const m = buildAgentMessage({ ...headingTask, explanation: templateExplanation(headingTask) });
    assert.match(m, /\/career/);
    assert.match(m, /don't change anything/i);
    assert.match(buildAgentMessage(schemaTask), /don't invent/i);
  });

  test('model facts carry the finding details but never the site\'s logo address', () => {
    const f = factsFor(schemaTask);
    assert.deepEqual(f.pages[0].details.organization_schema, { missingFields: ['address'] });
    assert.deepEqual(f.pages[0].details.logo_url_returns_200, {});
    assert.ok(!JSON.stringify(f).includes('logo.png'));
    assert.equal(f.pages[0].issue, 'organization_schema, logo_url_returns_200');
  });
});

// ── end to end on a throwaway database ─────────────────────────────────────────────────────────────────────────────
dotenv.config();
const DB_NAME = `odito_weekly_diy_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
    if (!/localhost|127\.0\.0\.1/.test(uri)) throw new Error('not local');
    await mongoose.connect(uri, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([WeeklyPlan.init(), WeeklyTask.init(), WeeklyTaskEvent.init()]);
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => { if (up) return false; t.skip('local MongoDB not reachable'); return true; };

const P = new mongoose.Types.ObjectId();
const OWNER = new mongoose.Types.ObjectId();
let clock = new Date('2026-12-18T10:00:00Z');
const now = () => new Date(clock);
const generator = () => createGenerator({ config: weeklyConfig({ WEEKLY_TASKS_LLM_ENABLED: 'false' }), now });

describe('generator: empty plans and DIY tasks (live Mongo)', () => {
  test('an empty week says why, is rebuilt once findings exist, then stays as it is', async (t) => {
    if (skip(t)) return;
    const db = mongoose.connection.db;
    await db.collection('users').insertOne({ _id: OWNER, timezone: 'Asia/Kolkata', subscription: { plan: 'premium', status: 'active' } });
    await db.collection('seoprojects').insertOne({ _id: P, user_id: OWNER, main_url: `${HOST}/`, project_name: 'Site', status: 'active' });
    await db.collection('audit_runs').insertOne({ projectId: P, completedAt: CRAWL_AT });

    // 1. A fresh audit with nothing a weekly task covers -> empty plan with the reasons.
    const first = await generator().generatePlan({ projectId: String(P), trigger: 'audit' });
    assert.equal(first.created, true);
    assert.equal(first.tasks.length, 0);
    const codes = first.plan.notes.map((n) => n.code);
    assert.deepEqual(codes.slice(0, 2), ['NO_TASKS', 'NO_TASKS_SOURCES']);
    assert.match(first.plan.notes[0].text, /2026-12-18.*found nothing a weekly task can work on/);
    assert.match(first.plan.notes[1].text, /Search Console.*Google Business Profile.*keyword ranking/);

    // 2. The audit now has findings: the SAME week's empty plan is rebuilt (same row), with DIY tasks.
    await db.collection('seo_page_issues').insertMany([
      { projectId: P, status: 'open', issue_code: 'images_missing_alt_text', page_url: `${HOST}/about`, detected_value: `${HOST}/img/team.png`, before_snapshot: img(`${HOST}/img/team.png`) },
      { projectId: P, status: 'open', issue_code: 'multiple_h1_tags', page_url: `${HOST}/career`, context: { h1_count: 2 } },
      { projectId: P, status: 'open', issue_code: 'organization_schema', page_url: `${HOST}/contact`, context: { organization: { status: 'incomplete', missing: ['address'] } } },
      { projectId: P, status: 'open', issue_code: 'faq_schema', page_url: `${HOST}/faq` },
    ]);
    clock = new Date('2026-12-18T11:00:00Z');
    const second = await generator().generatePlan({ projectId: String(P), trigger: 'manual' });
    assert.equal(second.created, true);
    assert.equal(String(second.plan._id), String(first.plan._id), 'the empty week row is reused');
    assert.deepEqual(second.tasks.map((x) => x.catalogId).sort(), ['DIY-ALT-TEXT', 'DIY-HEADINGS', 'DIY-SCHEMA']);
    assert.ok(!second.plan.notes.some((n) => n.code === 'NO_TASKS'));
    assert.equal(await WeeklyPlan.countDocuments({ projectId: P }), 1);

    // 3. A plan WITH tasks is final for the week.
    const third = await generator().generatePlan({ projectId: String(P), trigger: 'manual' });
    assert.equal(third.created, false);
    assert.equal(await WeeklyTask.countDocuments({ projectId: P }), 3);

    // 4. Verification: a newer crawl without the findings confirms the tasks; the alt one is matched by image address.
    const tasks = await WeeklyTask.find({ projectId: P }).lean();
    const headings = tasks.find((x) => x.catalogId === 'DIY-HEADINGS');
    const alt = tasks.find((x) => x.catalogId === 'DIY-ALT-TEXT');
    assert.equal(await verifyTask(headings, { db }), null, 'no newer crawl yet and not marked done: nothing to say');
    await db.collection('audit_runs').insertOne({ projectId: P, completedAt: new Date('2026-12-19T07:00:00Z') });
    await db.collection('seo_page_issues').updateOne({ projectId: P, issue_code: 'multiple_h1_tags' }, { $set: { status: 'resolved' } });
    const vh = await verifyTask(headings, { db });
    assert.equal(vh.status, 'verified');
    assert.match(vh.outcome.text, /Fixed on 1 page/);
    const va = await verifyTask({ ...alt, userMarkedDoneAt: new Date('2026-12-18T12:00:00Z') }, { db });
    assert.equal(va.status, 'not_fixed', 'the image still has no alt text in the newer crawl');
    assert.match(va.reasons[0], /1 image/);
  });
});
