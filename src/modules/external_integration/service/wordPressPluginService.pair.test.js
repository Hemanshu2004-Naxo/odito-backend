import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import wordPressPluginService, { SITE_URL_MISMATCH, allowedSiteHosts } from './wordPressPluginService.js';
import WordPressPairingToken from '../model/WordPressPairingToken.js';
import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import WordPressConnection from '../model/WordPressConnection.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * POST /api/wordpress/plugin/pair — the site check and the WordPress connection link, without a database:
 * every model call the service makes is mocked and recorded.
 */

const PROJECT = '64b00000000000000000000a';
const USER = '64a00000000000000000000a';
const CONNECTION = '64c00000000000000000000c';
const TOKEN = 'x'.repeat(43);

let project; let connection; let claims; let tokenUpdates; let installs; let security;

const chain = (value) => ({ select() { return this; }, lean: async () => value });

beforeEach(() => {
  project = { _id: PROJECT, project_name: 'Example Co', main_url: 'https://example.com' };
  connection = null;
  claims = []; tokenUpdates = []; installs = []; security = [];
  mock.method(WordPressPairingToken, 'findOne', async () => ({
    _id: 'tok1', project_id: PROJECT, user_id: USER, used_at: null, expires_at: new Date(Date.now() + 60_000),
  }));
  mock.method(WordPressPairingToken, 'updateOne', async (filter, update) => { tokenUpdates.push(update); return { modifiedCount: 1 }; });
  mock.method(WordPressPairingToken, 'findOneAndUpdate', async (filter) => { claims.push(filter); return { _id: 'tok1', project_id: PROJECT }; });
  mock.method(WordPressPluginInstallation, 'findOneAndUpdate', async (filter, update) => { installs.push(update.$set); return { ...update.$set }; });
  mock.method(SeoProject, 'findById', () => chain(project));
  mock.method(WordPressConnection, 'findOne', () => chain(connection));
  mock.method(LoggerUtil, 'security', (event, user, ctx) => { security.push({ event, ...ctx }); });
  for (const m of ['service', 'debug', 'warn', 'info']) mock.method(LoggerUtil, m, () => {});
});
afterEach(() => mock.restoreAll());

const pair = (siteUrl) => wordPressPluginService.pairPlugin({ token: TOKEN, siteUrl, wordpressVersion: '6.7', pluginVersion: '1.2.0' });

describe('pairing: the plugin\'s site must be the project\'s website', () => {
  test('a different domain is refused with SITE_URL_MISMATCH and the token is NOT claimed', async () => {
    await assert.rejects(pair('https://other-site.com'), (err) => {
      assert.equal(err.code, SITE_URL_MISMATCH);
      assert.equal(err.statusCode, 400);
      return true;
    });
    assert.equal(claims.length, 0, 'the token was not consumed');
    assert.equal(installs.length, 0, 'no installation was written');
    assert.deepEqual(tokenUpdates, [{ $inc: { attempts: 1 } }]);
    assert.equal(security[0].reason, 'site_url_mismatch');
    assert.equal(security[0].submittedHost, 'other-site.com');
  });

  test('a different sub-domain of the same domain is refused', async () => {
    await assert.rejects(pair('https://blog.example.com'), { code: SITE_URL_MISMATCH });
    assert.equal(claims.length, 0);
  });

  test('www vs non-www, http vs https, a path and a trailing slash are accepted', async () => {
    for (const siteUrl of ['https://www.example.com', 'http://example.com/', 'https://WWW.Example.com/wp/']) {
      claims = []; installs = [];
      const result = await pair(siteUrl);
      assert.equal(claims.length, 1, siteUrl);
      assert.equal(installs.length, 1, siteUrl);
      assert.equal(result.projectId, PROJECT);
      assert.equal(result.projectName, 'Example Co');
      assert.ok(result.secret && result.pluginId);
    }
  });

  test('the host of the project\'s WordPress connection is accepted too', async () => {
    project.main_url = 'https://brand.example';
    connection = { _id: CONNECTION, site_url: 'https://www.shop-site.example' };
    await pair('https://shop-site.example');
    assert.equal(installs.length, 1);
  });

  test('main_url unparseable and no WordPress connection: refused and logged as unverifiable', async () => {
    project.main_url = 'not a url';
    await assert.rejects(pair('https://example.com'), { code: SITE_URL_MISMATCH });
    assert.equal(claims.length, 0);
    assert.equal(security[0].reason, 'site_url_unverifiable');
  });

  test('a missing project is refused the same way', async () => {
    project = null;
    await assert.rejects(pair('https://example.com'), { code: SITE_URL_MISMATCH });
    assert.equal(claims.length, 0);
  });
});

describe('pairing: wordpress_connection_id', () => {
  test('is saved when the project has a WordPress connection', async () => {
    connection = { _id: CONNECTION, site_url: 'https://example.com' };
    await pair('https://example.com');
    assert.equal(String(installs[0].wordpress_connection_id), CONNECTION);
  });

  test('is null when the project has none', async () => {
    await pair('https://example.com');
    assert.equal(installs[0].wordpress_connection_id, null);
  });
});

describe('allowedSiteHosts', () => {
  test('main_url and connection hosts, normalised and de-duplicated', () => {
    assert.deepEqual(allowedSiteHosts({ main_url: 'https://www.a.com' }, { site_url: 'http://a.com/' }), ['a.com']);
    assert.deepEqual(allowedSiteHosts({ main_url: 'https://a.com' }, { site_url: 'https://b.com' }), ['a.com', 'b.com']);
    assert.deepEqual(allowedSiteHosts(null, null), []);
  });
});
