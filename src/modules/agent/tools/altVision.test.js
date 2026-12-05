import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createAltVision, isPrivateAddress, estimateImageTokens } from './altVision.js';

const ctx = { project: { mainUrl: 'https://www.shop.example' } };
const result = (srcs) => JSON.stringify({ pageUrl: 'https://shop.example/about', images: srcs.map((src, i) => ({ src, alt: '', attachmentId: i + 1 })) });
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const imageResponse = (buf, type = 'image/png', status = 200) => ({
  status, headers: { get: (k) => ({ 'content-type': type, 'content-length': String(buf.length) })[k.toLowerCase()] ?? null },
  arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
});

describe('altVision', () => {
  test('a site image is fetched, resized to fit 512 px, sent as base64 JPEG with a label; tokens estimated', async () => {
    const png = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#3366cc' } }).png().toBuffer();
    const seen = [];
    const v = createAltVision({ lookup: publicDns, fetchImpl: async (url, opts) => { seen.push([url, opts.redirect]); return imageResponse(png); } });
    const out = await v.imageBlocks(ctx, result(['https://shop.example/u/hero.png']));
    assert.equal(out.images, 1);
    assert.deepEqual(seen, [['https://shop.example/u/hero.png', 'manual']]);
    assert.equal(out.blocks[0].type, 'text'); assert.match(out.blocks[0].text, /hero\.png.*attachmentId 1/);
    const img = out.blocks[1];
    assert.equal(img.type, 'image'); assert.equal(img.source.type, 'base64'); assert.equal(img.source.media_type, 'image/jpeg');
    const meta = await sharp(Buffer.from(img.source.data, 'base64')).metadata();
    assert.equal(meta.width, 512); assert.equal(meta.height, 288);
    assert.equal(out.estTokens, estimateImageTokens(512, 288));
  });
  test('other hosts, private addresses, redirects, SVG and non-images are skipped, never fetched past the rule', async () => {
    let fetched = 0;
    const v = createAltVision({
      lookup: async (host) => (host === 'shop.example' ? [{ address: '10.0.0.5' }] : [{ address: '93.184.216.34' }]),
      fetchImpl: async () => { fetched += 1; return imageResponse(Buffer.from('x')); },
    });
    const out = await v.imageBlocks(ctx, result(['https://cdn.other.example/a.png', 'https://shop.example/b.png', 'https://shop.example/c.svg', 'ftp://shop.example/d.png']));
    assert.equal(out.images, 0); assert.equal(fetched, 0);
    assert.deepEqual(out.skipped.map((s) => s.reason), ['other_host', 'private_address', 'svg', 'not_http']);

    const v2 = createAltVision({ lookup: publicDns, fetchImpl: async (url) => (url.endsWith('r.png') ? imageResponse(Buffer.from(''), 'text/html', 302) : imageResponse(Buffer.from('<html>'), 'text/html')) });
    const out2 = await v2.imageBlocks(ctx, result(['https://shop.example/r.png', 'https://shop.example/h.png']));
    assert.deepEqual(out2.skipped.map((s) => s.reason), ['http_302', 'not_image']);
  });
  test('at most maxImages are sent; private address ranges are recognised', async () => {
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } }).png().toBuffer();
    const v = createAltVision({ maxImages: 1, lookup: publicDns, fetchImpl: async () => imageResponse(png) });
    const out = await v.imageBlocks(ctx, result(['https://shop.example/1.png', 'https://shop.example/2.png']));
    assert.equal(out.images, 1); assert.deepEqual(out.skipped.map((s) => s.reason), ['over_limit']);
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) assert.ok(isPrivateAddress(ip), ip);
    assert.equal(isPrivateAddress('93.184.216.34'), false);
  });
});
