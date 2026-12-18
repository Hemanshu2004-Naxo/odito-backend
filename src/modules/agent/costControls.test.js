import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { asksForChange, connectionNotes, classifyTask, costPlan, costControlsConfig, requestThinking, selectTools, applySuggestFirst, precheck, PRECHECK, FOCUS_TOOLS } from './costControls.js';
import { buildAgentMessage } from '../weekly_tasks/service/agentHandoff.js';
import { TOOL_DEFINITIONS } from './tools/definitions/index.js';

const custom = (text) => ({ kind: 'custom', text });
const ALT = 'Please help me add alt text to these 2 images:\n• hero.webp (on the home page)\n• team-photo.jpg (on /contact-us)\n\nLook at each page and write a short, plain description of what each image shows, then propose it so I can approve it before anything changes. Only change these.';
const CONNECTED = { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' }, searchConsole: { connected: true }, businessProfile: { connected: true } };
const withWp = (wordpress) => ({ connections: { ...CONNECTED, wordpress } });

describe('classifyTask', () => {
  test('a Weekly Tasks alt-text handoff on 2 images is simple / alt and writes', () => {
    assert.deepEqual(classifyTask(custom(ALT)), { type: 'simple', focus: 'alt', targets: 2, writes: true });
  });
  test('title, meta description and title+meta requests on one page are simple with their own focus', () => {
    assert.equal(classifyTask(custom('Fix the page title of /about please.')).focus, 'title');
    assert.equal(classifyTask(custom('Write a better meta description for /about')).focus, 'meta');
    const both = classifyTask(custom('Fix the title and meta description of /about'));
    assert.equal(both.focus, 'title_meta'); assert.equal(both.type, 'simple');
  });
  test('the same fix on many pages or site-wide is standard', () => {
    assert.equal(classifyTask(custom('Add alt text to every image on my site')).type, 'standard');
    const many = Array.from({ length: 7 }, (_, i) => `• img${i}.webp (on /p${i})`).join('\n');
    assert.equal(classifyTask(custom(`Please help me add alt text to these 7 images:\n${many}\n\nOnly change these.`)).type, 'standard');
  });
  test('fix_issues is standard with every tool; audits and strategy are complex', () => {
    assert.deepEqual(classifyTask({ kind: 'fix_issues' }), { type: 'standard', focus: 'general', targets: 0, writes: true });
    assert.equal(classifyTask(custom('Run a full SEO audit of my website')).type, 'complex');
    assert.equal(classifyTask(custom('Give me an SEO strategy for the next 3 months')).type, 'complex');
  });
  test('"My site audit found broken links" is not an audit request; explain-only tasks write nothing', () => {
    const c = classifyTask(custom('My site audit found broken links on this page:\n• /blog\n\nExplain each broken link and what my developer should change. Don\'t change anything.'));
    assert.equal(c.type, 'standard'); assert.equal(c.writes, false);
  });
  test('data questions, reviews and low-CTR pages get their own focus', () => {
    assert.equal(classifyTask(custom('Which pages lost the most clicks this month?')).focus, 'data');
    assert.equal(classifyTask(custom('Please help me reply to the 3 reviews that have no reply yet.')).focus, 'reviews');
    assert.equal(classifyTask(custom('This page shows up in Google but few people click it:\n• /pricing')).focus, 'ctr');
  });
  test('the real handoff texts for every Weekly Tasks catalog type classify as intended', () => {
    const t = (catalogId, targets = [{ kind: 'page', url: 'https://shop.example/about' }], values = {}) => classifyTask(custom(buildAgentMessage({ catalogId, targets, evidence: { values } })));
    assert.equal(t('AUTO-TITLE').type, 'simple');
    assert.equal(t('AUTO-META').focus, 'meta');
    assert.equal(t('AUTO-ALT', [{ kind: 'image', url: 'https://shop.example/a.webp', pageUrl: 'https://shop.example/about' }]).focus, 'alt');
    assert.equal(t('AUTO-CTR').focus, 'ctr');
    assert.equal(t('DIY-REVIEW-REPLY', [], { count: 2 }).focus, 'reviews');
    assert.equal(t('DEV-BROKEN-LINKS').type, 'standard');
  });
});

describe('questions are never blocked (run 6b10050858567b18ca5bd954 was blocked on WordPress, the next one on an expired Search Console)', () => {
  // Nothing connected at all: every question still goes to the model, which answers from the data Odito saved.
  const NOTHING = { connections: { wordpress: { connected: false, bridgeInstalled: false, bridgeVersion: null }, searchConsole: { connected: false }, analytics: { connected: false }, businessProfile: { connected: false } } };
  const CASES = [
    // [question, focus, the plan's topic flag (needsAnalytics / needsSearchConsole) or null]
    ['how is my google analytics loosk like', 'data', 'analytics'],
    ['how is my google analitycs doing', 'data', 'analytics'],
    ['GA4 sessions last 30 days?', 'data', 'analytics'],
    ['Summarise my Search Console data', 'data', 'searchConsole'],
    ['serach console clicks last week', 'data', 'searchConsole'],
    ['whats my ctr', 'ctr', 'searchConsole'],
    ['tell me my domain rank', 'data', null],
    ['tell me the keywords that are in the top 10', 'data', null],
    ['tell me my keywords that are on page 2', 'data', null],
    ['what is my seo score', 'data', null],
    ['what is my seo scroe', 'general', null],
    ['What should I fix first this week?', 'general', null],
    ['Summarise my open SEO issues', 'general', null],
    ['Why did my rankings change?', 'data', null],
    ['How do I improve my traffic?', 'data', null],
    ['show me my backlinks', 'data', null],
    ['What is the meta title of /about?', 'title', null],
    ['Which images have no alt text?', 'alt', null],
    ['hello', 'chat', null],
    ['Run a full SEO audit of my website', 'general', null],
    ['ok now my search console data', 'data', 'searchConsole'],
    ['how are my google reviews', 'reviews', null],
  ];
  for (const [q, focus, topic] of CASES) {
    test(`"${q}" -> ${focus}${topic ? ` (${topic})` : ''}, reads only, never blocked`, () => {
      const p = costPlan(custom(q), {});
      assert.equal(p.focus, focus); assert.equal(p.writes, false, 'a question is not a request to change the site');
      assert.equal(precheck(p, NOTHING), null, 'with nothing connected the question still runs');
      assert.equal(p.needsAnalytics, topic === 'analytics'); assert.equal(p.needsSearchConsole, topic === 'searchConsole');
    });
  }
  test('the model is told the connection facts: expired Search Console = answer from saved data, reconnect as a last line', () => {
    const note = connectionNotes({ connections: { ...NOTHING.connections, analytics: { connected: true } } });
    assert.match(note, /Search Console not connected or expired/); assert.match(note, /Google Analytics connected/);
    assert.match(note, /never stops a question: answer from the data Odito already saved/);
    assert.match(note, /WordPress not connected \(only needed to change the site\)/);
    assert.match(connectionNotes({}), /Google Analytics unknown/);
  });
  test('requests to change the site still need WordPress (typo\'d or phrased as "can you")', () => {
    for (const q of ['Fix the page title of /about please.', 'Can you add alt text to hero.webp on /about?', 'Rewrite the meta descriptions on all my pages', 'pls fix my titles', 'yes, go ahead']) {
      const p = costPlan(custom(q), {});
      assert.equal(p.writes, true, q); assert.equal(precheck(p, NOTHING).code, PRECHECK.WORDPRESS, q);
    }
    assert.equal(costPlan({ kind: 'fix_issues' }, {}).writes, true);
  });
  test('a vague follow-up keeps the chat\'s topic (focus, tools, GA4 check); one with its own topic does not', () => {
    const chat = [custom('and last month?'), custom('how is my google analytics loosk like')]; // newest first
    const p = costPlan(custom('compare that with the month before'), {}, { previousTasks: chat });
    assert.equal(p.focus, 'data'); assert.equal(p.needsAnalytics, true); assert.equal(p.writes, false);
    assert.deepEqual(p.tools, [...FOCUS_TOOLS.data]);
    assert.equal(precheck(p, NOTHING), null);
    assert.equal(costPlan(custom('Summarise my open SEO issues'), {}, { previousTasks: chat }).needsAnalytics, false);
    assert.equal(costPlan(custom('which channel is best?'), {}, { previousTasks: [custom('Summarise my Search Console data')] }).needsSearchConsole, true);
    assert.equal(costPlan(custom('and the other page?'), {}, { previousTasks: [custom('Fix the page title of /about')] }).focus, 'general');
    // A follow-up that asks for a change still writes.
    assert.equal(costPlan(custom('yes, go ahead'), {}, { previousTasks: chat }).writes, true);
  });
  test('step by step: a 10-page Weekly Tasks handoff is ONE simple item, and "Yes, do the next one" continues it', () => {
    const targets = Array.from({ length: 10 }, (_, i) => ({ kind: 'page', url: `https://krishna.example/page-${i}` }));
    const handoff = custom(buildAgentMessage({ catalogId: 'AUTO-META', targets, evidence: { values: {} } }));
    assert.match(handoff.text, /Start with the first one only/);
    const first = costPlan(handoff, {});
    assert.equal(first.focus, 'meta'); assert.equal(first.taskType, 'simple'); assert.equal(first.oneItem, true); assert.equal(first.writes, true);
    const next = costPlan(custom('Yes, do the next one.'), {}, { previousTasks: [custom('Yes, do the next one.'), handoff] });
    assert.equal(next.focus, 'meta'); assert.equal(next.taskType, 'simple'); assert.equal(next.oneItem, true);
    assert.equal(next.writes, true); assert.deepEqual(next.tools, [...FOCUS_TOOLS.meta]);
    // The manual version (WordPress not connected: "I will make the change myself") stays manual: never the WordPress block.
    const manual = custom(buildAgentMessage({ catalogId: 'AUTO-META', targets, manualFallback: true, evidence: { values: {} } }));
    const manualNext = costPlan(custom('Yes, do the next one.'), {}, { previousTasks: [manual] });
    assert.equal(manualNext.writes, false); assert.equal(precheck(manualNext, NOTHING), null);
    // One target: nothing to add.
    assert.doesNotMatch(buildAgentMessage({ catalogId: 'AUTO-META', targets: targets.slice(0, 1), evidence: { values: {} } }), /first one only/);
  });
  test('a question and a change request in one message writes', () => {
    assert.equal(asksForChange('Which titles are too long? Shorten them.'), true);
    assert.equal(asksForChange('What should I fix first? Tell me which pages to change.'), false);
  });
});

describe('costPlan: model, thinking, caps and tools per task type', () => {
  test('simple -> Haiku 5.5, no thinking, 1500 max_tokens, 4 steps, alt tools only', () => {
    const p = costPlan(custom(ALT), {});
    assert.equal(p.model, 'claude-haiku-5-5'); assert.deepEqual(p.thinking, { mode: 'off' });
    assert.equal(p.maxOutputTokens, 1500); assert.equal(p.maxSteps, 4);
    assert.deepEqual(p.tools, ['read_issues', 'read_page_seo', 'read_crawled_page', 'propose_image_alt', 'suggest_change']);
  });
  test('standard -> Haiku 5.5, thinking on (low), 3500, 8 steps, every tool', () => {
    const p = costPlan({ kind: 'fix_issues' }, {});
    assert.equal(p.model, 'claude-haiku-5-5'); assert.equal(p.thinking.effort, 'low'); assert.equal(p.thinking.budgetTokens, 2000);
    assert.equal(p.maxOutputTokens, 3500); assert.equal(p.maxSteps, 8); assert.equal(p.tools, null);
  });
  test('complex -> Haiku 5.5, thinking medium, 12000 > 8000', () => {
    const p = costPlan(custom('Run a full SEO audit of my site'), {});
    assert.equal(p.model, 'claude-haiku-5-5'); assert.equal(p.thinking.effort, 'medium');
    // Haiku 5.5 only (config/llmModels.js): Opus / Sonnet overrides are refused, with no opt-in.
    assert.equal(costPlan(custom('Run a full SEO audit of my site'), { AGENT_MODEL_COMPLEX: 'claude-opus-5-5' }).model, 'claude-haiku-5-5');
    assert.equal(costPlan(custom('Run a full SEO audit of my site'), { AGENT_MODEL_COMPLEX: 'claude-sonnet-5-5' }).model, 'claude-haiku-5-5');
    assert.equal(costPlan(custom('Run a full SEO audit of my site'), { AGENT_MODEL_COMPLEX: 'claude-haiku-5-5' }).model, 'claude-haiku-5-5');
    assert.ok(p.maxOutputTokens > p.thinking.budgetTokens);
  });
  test('env: AGENT_MODEL forces one model; AGENT_MODEL_SIMPLE overrides one type; AGENT_THINKING=off', () => {
    assert.equal(costPlan({ kind: 'fix_issues' }, { AGENT_MODEL: 'claude-haiku-5-5' }).model, 'claude-haiku-5-5');
    assert.equal(costPlan(custom(ALT), { AGENT_MODEL: 'claude-sonnet-4-6' }).model, 'claude-haiku-5-5', 'a non-Haiku-5.5 force is refused');
    assert.equal(costPlan(custom(ALT), { AGENT_MODEL_SIMPLE: 'claude-haiku-4-5' }).model, 'claude-haiku-5-5');
    assert.deepEqual(costPlan({ kind: 'fix_issues' }, { AGENT_THINKING: 'off' }).thinking, { mode: 'off' });
  });
  test('config: DAILY_CLAUDE_BUDGET_USD default 2, 0 allowed (guard off), junk ignored', () => {
    assert.equal(costControlsConfig({}).dailyBudgetUsd, 2);
    assert.equal(costControlsConfig({ DAILY_CLAUDE_BUDGET_USD: '0' }).dailyBudgetUsd, 0);
    assert.equal(costControlsConfig({ DAILY_CLAUDE_BUDGET_USD: 'lots' }).dailyBudgetUsd, 2);
    assert.equal(costControlsConfig({ AGENT_COST_CONTROLS_ENABLED: 'false' }).enabled, false);
  });
  test('small talk ("Hi", "Hlii", "thanks") is a one-call chat: simple, no tools, writes nothing, never blocked', () => {
    for (const q of ['Hi', 'hii', 'Hlii', 'Hiii!', 'hello', 'Helo odito', 'hey there', 'Good morning!', 'Thanks', 'thank you so much 🙏', 'ok thanks', 'bye', 'Hi, how are you?', 'what can you do?', 'Who are you']) {
      const p = costPlan(custom(q), {});
      assert.deepEqual([p.focus, p.taskType, p.writes, p.tools], ['chat', 'simple', false, []], q);
      assert.equal(precheck(p, { connections: {} }), null, q);
    }
    // A real topic, or an answer to the agent's own question ("Shall I do the next one?"), is never small talk.
    for (const q of ['Hi, fix the alt text on /about', 'hello how is my traffic', 'hey which pages lost clicks', 'ok', 'yes', 'Yes please', 'next', 'help']) {
      assert.notEqual(classifyTask(custom(q)).focus, 'chat', q);
    }
  });
  test('On-Page "Fix with AI": the step-by-step line is not a data question; field issues stay simple field fixes', () => {
    const STEP = 'Start with the first one only. Then tell me how many are left and ask me before doing the next one.';
    const ask = (title) => custom(`Please help me fix this On-Page issue on my site: "${title}".\n\nPages:\n• /a\n• /b\n• and 3 more\n\nLook at each page first, then suggest the fix so I can approve it before anything changes. ${STEP}`);
    assert.deepEqual(['focus', 'oneItem'].map((k) => costPlan(ask('Page Title Too Short'), {})[k]), ['title', true]);
    const h = costPlan(ask('Heading hierarchy errors detected'), {});
    assert.deepEqual([h.focus, h.tools, h.oneItem], ['general', null, true]);
    // BreadcrumbList is ONE site-wide fix: its own tools, never one page at a time (even when the text says so).
    const b = costPlan(ask('BreadcrumbList Schema Missing'), {});
    assert.deepEqual([b.focus, b.tools, b.oneItem, b.writes], ['breadcrumb', ['read_issues', 'breadcrumb_fix_preview', 'propose_breadcrumb_schema'], false, true]);
    assert.equal(classifyTask(custom('How many pages have no H1?')).focus, 'data', 'a real "how many" question is still data');
  });
  test('every focus lists only real tool names', () => {
    const names = new Set(TOOL_DEFINITIONS.map((d) => d.name));
    for (const [focus, tools] of Object.entries(FOCUS_TOOLS)) for (const t of tools || []) assert.ok(names.has(t), `${focus}: ${t}`);
  });
});

describe('requestThinking', () => {
  test('5.x models: off = disabled; on = adaptive + effort (they reject a budget)', () => {
    assert.deepEqual(requestThinking({ model: 'claude-haiku-5-5', thinking: { mode: 'off' } }), { thinking: { type: 'disabled' } });
    assert.deepEqual(requestThinking({ model: 'claude-sonnet-5-5', thinking: { mode: 'on', effort: 'low', budgetTokens: 2000 }, maxOutputTokens: 3500 }), { thinking: { type: 'adaptive' }, outputConfig: { effort: 'low' } });
  });
  test('older models: off = nothing sent; on = a budget kept below max_tokens', () => {
    assert.deepEqual(requestThinking({ model: 'claude-sonnet-4-6', thinking: { mode: 'off' } }), {});
    assert.deepEqual(requestThinking({ model: 'claude-sonnet-4-6', thinking: { mode: 'on', budgetTokens: 2000 }, maxOutputTokens: 3500 }), { thinking: { type: 'enabled', budget_tokens: 2000 } });
    assert.deepEqual(requestThinking({ model: 'claude-opus-4-6', thinking: { mode: 'on', budgetTokens: 8000 }, maxOutputTokens: 4096 }), { thinking: { type: 'enabled', budget_tokens: 3072 } });
  });
});

describe('selectTools', () => {
  const all = ['draft_review_reply', 'propose_image_alt', 'propose_meta_title', 'read_issues', 'read_page_seo'].map((name) => ({ name }));
  test('keeps only the plan\'s tools, in the registry\'s (sorted) order; null keeps all', () => {
    assert.deepEqual(selectTools(all, { tools: ['read_page_seo', 'propose_image_alt', 'read_issues'] }).map((t) => t.name), ['propose_image_alt', 'read_issues', 'read_page_seo']);
    assert.equal(selectTools(all, { tools: null }), all);
  });
});

describe('precheck (no model call when it blocks)', () => {
  const plan = costPlan(custom(ALT), {});
  test('WordPress not connected / Bridge missing / Bridge older than 1.5.0 / no version -> blocked with steps', () => {
    assert.equal(precheck(plan, withWp({ connected: false })).code, PRECHECK.WORDPRESS);
    assert.equal(precheck(plan, withWp({ connected: true, bridgeInstalled: false })).code, PRECHECK.BRIDGE_MISSING);
    assert.equal(precheck(plan, withWp({ connected: true, bridgeInstalled: true, bridgeVersion: '1.4.9' })).code, PRECHECK.BRIDGE_OLD);
    assert.equal(precheck(plan, withWp({ connected: true, bridgeInstalled: true, bridgeVersion: null })).code, PRECHECK.BRIDGE_OLD);
    for (const wp of [{ connected: false }, { connected: true, bridgeInstalled: false }, { connected: true, bridgeInstalled: true, bridgeVersion: '1.2.0' }]) {
      const { summary } = precheck(plan, withWp(wp));
      assert.ok(summary.split('\n').length <= 5); assert.match(summary, /then run this again\.$/);
    }
  });
  test('Bridge 1.5.0 and newer passes (semver, not string order)', () => {
    assert.equal(precheck(plan, withWp({ connected: true, bridgeInstalled: true, bridgeVersion: '1.5.0' })), null);
    assert.equal(precheck(plan, withWp({ connected: true, bridgeInstalled: true, bridgeVersion: '1.10.0' })), null);
  });
  test('a task that changes nothing on the site never needs WordPress', () => {
    const p = costPlan(custom('Please help me fix the page title of this page:\n• /about\n\nRead each page and suggest a clear title, then tell me what to change. I will make the change myself. Only change this one.'), {});
    assert.equal(precheck(p, withWp({ connected: false })), null);
  });
  test('a missing or expired Google connection never blocks: Odito answers from the data it saved earlier', () => {
    const off = { connections: { ...CONNECTED, wordpress: { connected: false }, searchConsole: { connected: false }, analytics: { connected: false }, businessProfile: { connected: false } } };
    for (const q of ['how is my google analytics loosk like', 'How many impressions did /about get in Search Console?', 'ok now my search console data', 'Please help me reply to the 2 reviews that have no reply yet.']) {
      assert.equal(precheck(costPlan(custom(q), {}), off), null, q);
    }
  });
});

describe('suggest first (owner decision 2026-12-04)', () => {
  const named = (...names) => names.map((name) => ({ name }));
  test('titles, meta descriptions and alt text are offered as suggest_change only; other propose tools stay', () => {
    const out = applySuggestFirst(named('propose_canonical', 'propose_image_alt', 'propose_meta_description', 'propose_meta_title', 'read_page_seo', 'suggest_change'));
    assert.deepEqual(out.map((t) => t.name), ['propose_canonical', 'read_page_seo', 'suggest_change']);
  });
  test('without suggest_change in the set nothing is removed; on by default, off with AGENT_SUGGEST_FIRST=false', () => {
    assert.deepEqual(applySuggestFirst(named('propose_meta_title')).map((t) => t.name), ['propose_meta_title']);
    assert.equal(costControlsConfig({}).suggestFirst, true);
    assert.equal(costControlsConfig({ AGENT_SUGGEST_FIRST: 'false' }).suggestFirst, false);
  });
});

describe('precheck on a Wix site (no WordPress)', () => {
  const fix = costPlan({ kind: 'fix_issues', maxProposals: 3 }, {});
  const wixCtx = (wix, platform = 'wix') => ({ site: { platform }, connections: { ...CONNECTED, wordpress: { connected: false }, wix } });
  test('a fix task on a connected Wix site runs (never the WordPress block)', () => {
    assert.equal(precheck(fix, wixCtx({ connected: true })), null);
    assert.equal(precheck(fix, wixCtx({ connected: true }, 'unknown')), null, 'a tested Wix connection alone is enough');
  });
  test('Wix detected but not connected: asks to connect Wix, not WordPress', () => {
    const b = precheck(fix, wixCtx({ connected: false }));
    assert.equal(b.code, PRECHECK.WIX);
    assert.doesNotMatch(b.summary, /WordPress|Bridge/);
    assert.match(b.summary, /Wix/); assert.match(b.summary, /then run this again\.$/);
  });
  test('a WordPress site is unchanged', () => {
    assert.equal(precheck(fix, withWp({ connected: false })).code, PRECHECK.WORDPRESS);
  });
  test('the model is told the site is Wix and that missing propose_* tools do not block', () => {
    const note = connectionNotes(wixCtx({ connected: true }));
    assert.match(note, /built on Wix \(Wix connected\)/);
    assert.match(note, /never ask the owner to connect WordPress/);
    assert.match(note, /suggest_change/);
    assert.match(connectionNotes(withWp({ connected: false })), /WordPress not connected/);
  });
});
