import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createWixApi, classifyWixError, wixApiBase, WIX_API_BASE_DEFAULT } from './wixApi.js';

const KEY = 'IST.secret-api-key-value-0123456789abcdef';
const SITE = '1a2b3c4d-1234-5678-9abc-1234567890ab';
const creds = { apiKey: KEY, siteId: SITE };
const httpError = (status, data) => Object.assign(new Error('Request failed'), { response: { status, data } });

describe('wixApi', () => {
  test('sends the raw key in Authorization and the site in wix-site-id; Set replaces tags with publish:true', async () => {
    const calls = [];
    const api = createWixApi({ base: 'https://wix.test', http: async (config) => { calls.push(config); return { data: { itemSeoTags: [{ itemId: 'c1dmp', tags: [] }], pagingMetadata: { hasNext: false } } }; } });
    await api.listStaticPageSeoTags(creds);
    await api.setItemSeoTags(creds, 'c1dmp', [{ type: 'title', children: 'T' }], { publish: true });
    assert.equal(calls[0].url, 'https://wix.test/seo-metatags-server/v1/item-seo-tags/STATIC_PAGE');
    assert.equal(calls[0].headers.Authorization, KEY);
    assert.equal(calls[0].headers['wix-site-id'], SITE);
    assert.equal(calls[0].maxRedirects, 0);
    assert.equal(calls[1].method, 'PATCH');
    assert.deepEqual(calls[1].data, { itemSeoTags: { tags: [{ type: 'title', children: 'T' }] }, fieldMask: 'tags', publish: true });
  });

  test('follows list cursors', async () => {
    let n = 0;
    const api = createWixApi({ base: 'https://wix.test', http: async (config) => {
      n += 1;
      return { data: config.params['paging.cursor'] ? { itemSeoTags: [{ itemId: 'b' }] } : { itemSeoTags: [{ itemId: 'a' }], pagingMetadata: { hasNext: true, cursors: { next: 'CUR' } } } };
    } });
    assert.deepEqual((await api.listStaticPageSeoTags(creds)).map((i) => i.itemId), ['a', 'b']);
    assert.equal(n, 2);
  });

  test('errors are typed and never carry the key', async () => {
    const api = createWixApi({ base: 'https://wix.test', http: async () => { throw Object.assign(httpError(403, { message: `denied for ${KEY}` }), { config: { headers: { Authorization: KEY } } }); } });
    await assert.rejects(api.getItemSeoTags(creds, 'c1dmp'), (e) => {
      assert.equal(e.code, 'WIX_PERMISSION_DENIED');
      assert.ok(!JSON.stringify({ m: e.message, d: e.details, c: e.code }).includes(KEY));
      return true;
    });
  });

  test('classification: permission, draft-only save (partial), unknown write outcome, missing site', () => {
    assert.equal(classifyWixError(httpError(401, {})).code, 'WIX_UNAUTHORIZED');
    const draft = classifyWixError(httpError(400, { details: { applicationError: { code: 'DRAFT_SAVED_NOT_PUBLISHED', data: { draftSaved: true } } } }), { write: true });
    assert.equal(draft.code, 'DRAFT_SAVED_NOT_PUBLISHED');
    assert.equal(draft.kind, 'partial');
    assert.equal(classifyWixError(httpError(503, {}), { write: true }).kind, 'uncertain');
    assert.equal(classifyWixError(httpError(503, {})).kind, 'refused');
    assert.equal(classifyWixError(Object.assign(new Error('t'), { code: 'ECONNABORTED' }), { write: true }).kind, 'uncertain');
    assert.equal(classifyWixError(httpError(400, { details: { applicationError: { code: 'UNABLE_TO_EXTRACT_MS_ID' } } })).code, 'WIX_INVALID_SITE');
  });

  test('the dev base override is ignored in production', () => {
    assert.equal(wixApiBase({ WIX_API_BASE: 'http://127.0.0.1:5099', NODE_ENV: 'development' }), 'http://127.0.0.1:5099');
    assert.equal(wixApiBase({ WIX_API_BASE: 'http://127.0.0.1:5099', NODE_ENV: 'production' }), WIX_API_BASE_DEFAULT);
  });
});
