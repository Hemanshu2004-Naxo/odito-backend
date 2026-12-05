/**
 * altVision — for alt-text tasks only (AGENT_ALT_TEXT_VISION=true): fetches the images a read_page_seo result lists
 * (already filtered to the images the request names) and returns them as base64 image blocks, resized to fit 512 px,
 * so the model describes what the image SHOWS instead of guessing from its file name.
 *
 * Safety: only http(s) images on the project's own host (www. ignored); every resolved address must be public; no
 * redirects followed; image/* content types only (SVG skipped); at most maxBytes read; a timeout per image. Any image
 * that fails a rule is skipped with a short reason; this never throws into the run.
 * Cost: an image costs about width*height/750 input tokens; a 512x512 image is about 350.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import sharp from 'sharp';

const PRIVATE_V4 = /^(127\.|0\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/;
const PRIVATE_V6 = /^(::1?$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|::ffff:)/i;
export const isPrivateAddress = (ip) => (net.isIP(ip) === 4 ? PRIVATE_V4.test(ip) : PRIVATE_V6.test(String(ip)));

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };
export const estimateImageTokens = (w, h) => Math.ceil((w * h) / 750);

export function createAltVision({
  fetchImpl = (...a) => fetch(...a),
  lookup = (host) => dns.lookup(host, { all: true }),
  resize = async (buf, max) => {
    const out = await sharp(buf, { limitInputPixels: 40_000_000 }).rotate().resize(max, max, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer({ resolveWithObject: true });
    return { data: out.data, width: out.info.width, height: out.info.height, mediaType: 'image/jpeg' };
  },
  maxImages = 5, maxBytes = 5 * 1024 * 1024, timeoutMs = 8000, maxSide = 512,
} = {}) {
  async function fetchOne(src, siteHost) {
    let url;
    try { url = new URL(src); } catch { return { skip: 'bad_url' }; }
    if (!['http:', 'https:'].includes(url.protocol)) return { skip: 'not_http' };
    if (hostOf(src) !== siteHost) return { skip: 'other_host' };
    if (/\.svg$/i.test(url.pathname)) return { skip: 'svg' };
    let addrs;
    try { addrs = await lookup(url.hostname); } catch { return { skip: 'dns' }; }
    if (!addrs?.length || addrs.some((a) => isPrivateAddress(a.address))) return { skip: 'private_address' };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url.href, { redirect: 'manual', signal: ac.signal, headers: { accept: 'image/*' } });
      if (res.status !== 200) return { skip: `http_${res.status}` };
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      if (!type.startsWith('image/') || type.includes('svg')) return { skip: 'not_image' };
      if (Number(res.headers.get('content-length') || 0) > maxBytes) return { skip: 'too_big' };
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) return { skip: 'too_big' };
      const img = await resize(buf, maxSide);
      return { block: { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data.toString('base64') } }, tokens: estimateImageTokens(img.width, img.height), width: img.width, height: img.height };
    } catch (e) {
      return { skip: e?.name === 'AbortError' ? 'timeout' : 'fetch_failed' };
    } finally { clearTimeout(timer); }
  }

  /**
   * @param {object} ctx tool context (ctx.project.mainUrl decides the allowed host)
   * @param {string} resultText read_page_seo's JSON result text
   * @returns {Promise<{ blocks: object[], images: number, estTokens: number, skipped: Array<{ src, reason }> }>}
   */
  async function imageBlocks(ctx, resultText) {
    const out = { blocks: [], images: 0, estTokens: 0, skipped: [] };
    let parsed;
    try { parsed = JSON.parse(resultText); } catch { return out; }
    const siteHost = hostOf(ctx?.project?.mainUrl);
    const images = Array.isArray(parsed?.images) ? parsed.images.filter((i) => typeof i?.src === 'string') : [];
    if (!siteHost || !images.length) return out;
    for (const img of images.slice(0, maxImages)) {
      const r = await fetchOne(img.src, siteHost);
      if (r.skip) { out.skipped.push({ src: img.src.slice(0, 200), reason: r.skip }); continue; }
      // A label before each image ties it to the URL the model must pass back to propose_image_alt.
      out.blocks.push({ type: 'text', text: `Image ${img.src}${img.attachmentId ? ` (attachmentId ${img.attachmentId})` : ''}:` }, r.block);
      out.images += 1; out.estTokens += r.tokens;
    }
    for (const img of images.slice(maxImages)) out.skipped.push({ src: img.src.slice(0, 200), reason: 'over_limit' });
    return out;
  }

  return Object.freeze({ imageBlocks });
}

export default { createAltVision, estimateImageTokens, isPrivateAddress };
