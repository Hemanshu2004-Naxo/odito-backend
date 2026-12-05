import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPlatform, detectSitePlatform } from './sitePlatform.js';

test('a working connection wins over every other signal', () => {
  assert.equal(classifyPlatform({ wixConnected: true, mainUrl: 'https://shop.example', generators: ['WordPress 6.6'] }).platform, 'wix');
  assert.deepEqual(classifyPlatform({ wordpressConnected: true, generators: ['Wix.com Website Builder'] }).source, 'connection');
});

test('Wix and WordPress.com addresses are recognised', () => {
  assert.equal(classifyPlatform({ mainUrl: 'https://samir13143.wixsite.com/vibrant-online-store' }).platform, 'wix');
  assert.equal(classifyPlatform({ mainUrl: 'https://x.wixstudio.io/home' }).platform, 'wix');
  assert.equal(classifyPlatform({ mainUrl: 'https://blog.wordpress.com' }).platform, 'wordpress');
  assert.equal(classifyPlatform({ mainUrl: 'https://notwixsite.com' }).platform, 'unknown', 'a look-alike domain is not Wix');
});

test('the crawl\'s generator meta and cms guess decide a custom domain', () => {
  assert.equal(classifyPlatform({ mainUrl: 'https://vibrant.shop', generators: ['Wix.com Website Builder'] }).platform, 'wix');
  assert.equal(classifyPlatform({ mainUrl: 'https://vibrant.shop', generators: ['WordPress 6.6.2'] }).platform, 'wordpress');
  assert.equal(classifyPlatform({ mainUrl: 'https://vibrant.shop', cms: 'shopify' }).platform, 'shopify');
  assert.deepEqual(classifyPlatform({ mainUrl: 'https://vibrant.shop' }), { platform: 'unknown', source: 'none', evidence: null });
});

test('detectSitePlatform reads the crawl only when needed, and a failed read is just "unknown"', async () => {
  let reads = 0;
  const load = async () => { reads += 1; return { generators: ['Wix.com Website Builder'], cms: null }; };
  assert.equal((await detectSitePlatform({ projectId: 'p', mainUrl: 'https://a.wixsite.com/x', loadCrawlSignals: load })).platform, 'wix');
  assert.equal(reads, 0);
  assert.equal((await detectSitePlatform({ projectId: 'p', mainUrl: 'https://vibrant.shop', loadCrawlSignals: load })).source, 'crawl');
  assert.equal((await detectSitePlatform({ projectId: 'p', mainUrl: 'https://vibrant.shop', loadCrawlSignals: async () => { throw new Error('db'); } })).platform, 'unknown');
});
