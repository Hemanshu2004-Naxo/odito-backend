import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_CAPABILITIES, capabilityForIssue, capabilityText, capabilitiesForClient } from './capabilities.js';
import { TOOL_DEFINITIONS } from './tools/definitions/index.js';
import { FOCUS_TOOLS, costPlan } from './costControls.js';
import { AGENT_SYSTEM_PROMPT, fixIssuesTaskText } from './prompt/agentPrompt.js';
import { createBreadcrumbTools } from './tools/definitions/breadcrumbTools.js';

describe('capability registry = the one source of truth', () => {
  test('every capability names real tools, all in its focus\'s tool list; scopes are page or site', () => {
    const names = new Set(TOOL_DEFINITIONS.map((t) => t.name));
    for (const c of AGENT_CAPABILITIES) {
      for (const t of c.tools) {
        assert.ok(names.has(t), `${c.key}: ${t} is a registered tool`);
        assert.ok((FOCUS_TOOLS[c.focus] || []).includes(t), `${c.key}: ${t} is in FOCUS_TOOLS.${c.focus}`);
      }
      assert.ok(['page', 'site'].includes(c.scope));
      assert.ok(c.manual.length > 20, `${c.key} has manual steps`);
    }
    const codes = AGENT_CAPABILITIES.flatMap((c) => c.issueCodes);
    assert.equal(new Set(codes).size, codes.length, 'an issue code belongs to one capability');
  });

  test('audit issue -> capability: breadcrumbs is a site-wide fix; author & Article schema is page by page; robots is not fixable', () => {
    assert.equal(capabilityForIssue('breadcrumblist_schema').scope, 'site');
    assert.equal(capabilityForIssue('article_schema').key, 'author_schema');
    assert.equal(capabilityForIssue('title_too_short').key, 'meta_title');
    assert.equal(capabilityForIssue('noindex_tags'), null);
    assert.equal(capabilityForIssue('sameas_array'), null);
    const client = capabilitiesForClient();
    assert.deepEqual(client.map((c) => c.key), AGENT_CAPABILITIES.map((c) => c.key));
    assert.ok(client.every((c) => !('tools' in c) && !('focus' in c)), 'the client gets no internals');
  });

  test('the agent text lists EVERY capability, generated from the registry; nothing hard-coded in the system prompt', () => {
    const text = capabilityText(FOCUS_TOOLS.title);
    for (const c of AGENT_CAPABILITIES) assert.ok(text.includes(c.label), `${c.label} is listed`);
    assert.match(text, /BreadcrumbList schema \(one change for the whole site\)/);
    assert.match(text, /Author & Article schema and heading levels: the owner clicks "Fix with AI"/);
    // suggest_change writes titles, descriptions and alt text, so a title request can honestly do all three.
    assert.match(text, /Tools for these are in this request: Meta titles; Meta descriptions; Image alt text\./);
    assert.match(capabilityText(FOCUS_TOOLS.faq), /Tools for these are in this request: FAQ schema\./);
    assert.doesNotMatch(AGENT_SYSTEM_PROMPT, /meta titles, meta descriptions, canonicals, FAQ schema, image alt text/);
    const task = fixIssuesTaskText(3);
    for (const c of AGENT_CAPABILITIES) assert.ok(task.includes(c.label.toLowerCase()), `fix task names ${c.label}`);
  });

  test('a breadcrumb request gets the breadcrumb tools, site-wide (no one-at-a-time)', () => {
    const p = costPlan({ kind: 'custom', text: 'Please fix the BreadcrumbList Schema Missing issue. Start with the first one only.' }, {});
    assert.equal(p.focus, 'breadcrumb');
    assert.equal(p.oneItem, false);
  });
});

describe('breadcrumb tools', () => {
  const SITE = 'https://infiniteglobal.com';
  const urls = ['/blockchain/', '/blog/'].map((p) => `${SITE}${p}`);
  const trail = (u) => [{ name: 'Home', url: `${SITE}/` }, { name: 'X', url: u }];
  const deps = (over = {}) => ({
    affectedPages: async () => urls,
    site: async () => ({ connection: { site_url: SITE }, bridge: { installed: true, version: '1.11.0' } }),
    bridge: async () => ({ previewBreadcrumbOutput: async (_c, list) => ({ enabled: false, provider: 'rank_math', seo_plugin_breadcrumbs: { rank_math: false }, pages: list.map((u, i) => ({ url: u, kind: 'post', post_id: i + 1, trail: trail(u) })) }) }),
    fetchPages: async (list) => list.map((u) => ({ url: u, html: '<html><head></head></html>' })),
    ...over,
  });
  const ctx = { projectId: '65c000000000000000000001', runId: null };

  test('preview: ready, one site-wide fix, every page with its trail', async () => {
    const [preview] = createBreadcrumbTools(deps());
    const out = await preview.handler(ctx, {});
    assert.equal(out.status, 'ready');
    assert.equal(out.scope, 'site');
    assert.equal(out.pages_to_fix, 2);
    assert.match(out.pages, /\/blockchain\/: will_add \(Home › X\)/);
  });

  test('preview: old Bridge -> update_plugin with the version', async () => {
    const [preview] = createBreadcrumbTools(deps({ site: async () => ({ connection: { site_url: SITE }, bridge: { installed: true, version: '1.10.1' } }) }));
    const out = await preview.handler(ctx, {});
    assert.equal(out.status, 'update_plugin');
    assert.match(out.message, /Update the Odito SEO Bridge plugin to 1\.11\.0/);
  });

  test('propose: ONE change for all pages, trails from the Bridge (never the model); refused when not ready', async () => {
    const proposed = [];
    const changeService = async () => ({ propose: async (args) => { proposed.push(args); return { change: { _id: 'c1', status: 'proposed', expiresAt: null }, created: true }; } });
    const [, propose] = createBreadcrumbTools(deps({ changeService }));
    const out = await propose.handler(ctx, { reason: 'Adds breadcrumb schema to the flagged pages.' });
    assert.equal(proposed.length, 1);
    assert.equal(proposed[0].tool, 'breadcrumb_schema');
    assert.deepEqual(proposed[0].after.pages.map((p) => [p.url, p.postId, p.trail.length]), [[urls[0], 1, 2], [urls[1], 2, 2]]);
    assert.equal(out.pages_to_fix, 2);

    const [, blocked] = createBreadcrumbTools(deps({ changeService, fetchPages: async (list) => list.map((u) => ({ url: u, html: `<script type="application/ld+json">${JSON.stringify({ '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE}/` }, { '@type': 'ListItem', position: 2, name: 'X', item: u }] })}</script>` })) }));
    await assert.rejects(blocked.handler(ctx, { reason: 'Adds breadcrumb schema to the flagged pages.' }), (e) => e.code === 'NOT_APPLICABLE');
    assert.equal(proposed.length, 1, 'nothing proposed when a page already has one');
  });

  test('preview: a URL that is not an open finding is refused', async () => {
    const [preview] = createBreadcrumbTools(deps());
    await assert.rejects(preview.handler(ctx, { pageUrls: [`${SITE}/somewhere-else/`] }), (e) => e.code === 'TARGET_NOT_FOUND');
  });
});
