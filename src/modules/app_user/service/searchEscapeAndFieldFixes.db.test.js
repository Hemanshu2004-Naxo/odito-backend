import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

import { ProjectLinksService } from './projectLinks.service.js';
import GoogleAdsCampaign from '../model/GoogleAdsCampaign.js';
import contextExtractor from '../../recommendations/service/contextExtractor.js';

// 2026-12-16 index-audit bugs:
//  - user search text went raw into $regex (a.b matched axb, "(" threw)
//  - getLinkStatistics matched project_id on seo_internal_links (field is projectId)
//  - contextExtractor read seo_page_data by page_url (field is url)
// Run against a throwaway DB: MONGO_URI=mongodb://localhost:27017/odito_test_<name>

let mongoAvailable = false;
const projectId = new mongoose.Types.ObjectId();
const customerId = 'cust-regex-test';

before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 1500 });
    mongoAvailable = true;
  } catch {
    mongoAvailable = false;
  }
});

after(async () => {
  if (!mongoAvailable) return;
  const db = mongoose.connection.db;
  await Promise.all([
    db.collection('seo_internal_links').deleteMany({ projectId }),
    db.collection('seo_social_links').deleteMany({ projectId }),
    db.collection('seo_page_data').deleteMany({ projectId }),
    db.collection('seo_page_issues').deleteMany({ projectId }),
    GoogleAdsCampaign.collection.deleteMany({ project_id: projectId }),
  ]);
  await mongoose.connection.close();
});

const project = { _id: projectId, user_id: new mongoose.Types.ObjectId(), project_name: 'regex test' };

describe('search text is matched literally', () => {
  before(async () => {
    if (!mongoAvailable) return;
    await mongoose.connection.db.collection('seo_internal_links').insertMany([
      { projectId, url: 'https://example.com/a.b', sourceUrl: 'https://example.com/', discoveredAt: new Date(1) },
      { projectId, url: 'https://example.com/axb', sourceUrl: 'https://example.com/', discoveredAt: new Date(2) },
      { projectId, url: 'https://example.com/price-(usd)', sourceUrl: 'https://example.com/', discoveredAt: new Date(3) },
      { projectId, url: 'https://Other.example.org/Blog/post', sourceUrl: 'https://example.com/', discoveredAt: new Date(4) },
    ]);
    await GoogleAdsCampaign.collection.insertMany([
      { project_id: projectId, google_ads_customer_id: customerId, campaign_id: '1', name: 'Brand a.b', is_removed: false },
      { project_id: projectId, google_ads_customer_id: customerId, campaign_id: '2', name: 'Brand axb', is_removed: false },
      { project_id: projectId, google_ads_customer_id: customerId, campaign_id: '3', name: 'Sale (winter)', is_removed: false },
    ]);
  });

  const linkUrls = async (search) => {
    const res = await ProjectLinksService.getProjectLinks(project, { search, link_type: 'internal', limit: 50 });
    return JSON.stringify(res);
  };

  test('project links: a.b matches only a.b', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const out = await linkUrls('a.b');
    assert.ok(out.includes('https://example.com/a.b'));
    assert.ok(!out.includes('https://example.com/axb'));
  });

  test('project links: ( does not throw and matches the literal paren', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const out = await linkUrls('(');
    assert.ok(out.includes('price-(usd)'));
    assert.ok(!out.includes('https://example.com/axb'));
  });

  test('project links: plain text stays a case-insensitive substring match', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const out = await linkUrls('blog');
    assert.ok(out.includes('Blog/post'));
  });

  test('Google Ads campaigns: a.b and ( match literally', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const dot = await GoogleAdsCampaign.getProjectCampaigns(projectId, customerId, { search: 'a.b' });
    assert.deepEqual(dot.rows.map((r) => r.name), ['Brand a.b']);
    const paren = await GoogleAdsCampaign.getProjectCampaigns(projectId, customerId, { search: '(' });
    assert.deepEqual(paren.rows.map((r) => r.name), ['Sale (winter)']);
    const plain = await GoogleAdsCampaign.getProjectCampaigns(projectId, customerId, { search: 'brand' });
    assert.equal(plain.total, 2);
  });
});

describe('getLinkStatistics reads seo_internal_links by projectId', () => {
  test('counts the project links and their hosts', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const res = await ProjectLinksService.getLinkStatistics(project);
    assert.equal(res.success, true);
    assert.deepEqual(
      res.data,
      { totalLinks: 4, internalLinks: 4, externalLinks: 0, uniqueDomains: 2 },
    );
  });
});

describe('contextExtractor reads seo_page_data by url', () => {
  before(async () => {
    if (!mongoAvailable) return;
    const db = mongoose.connection.db;
    await db.collection('seo_page_data').insertOne({
      projectId, url: 'https://example.com/blog/post', page_type: 'Article', framework: 'wordpress', cms: 'WordPress', content: { word_count: 1815 },
    });
    await db.collection('seo_page_issues').insertOne({
      projectId, issue_code: 'REGEX_TEST_ISSUE', page_url: 'https://example.com/blog/post', status: 'open', dedup_key: `rx-${projectId}`,
    });
  });

  test('extract() picks up page type, framework and cms', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const { context } = await contextExtractor.extract(projectId.toString(), 'https://example.com/blog/post');
    assert.equal(context.pageType, 'Article');
    assert.equal(context.framework, 'wordpress');
    assert.equal(context.cms, 'wordpress');
    assert.equal(context.wordCount, 1815);
  });

  test('extractForIssueCode() uses the sample page data', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const { context, sampleUrls } = await contextExtractor.extractForIssueCode(projectId.toString(), 'REGEX_TEST_ISSUE');
    assert.deepEqual(sampleUrls, ['https://example.com/blog/post']);
    assert.equal(context.framework, 'wordpress');
  });
});
