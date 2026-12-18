/**
 * browserSsrfGuard — keeps a Puppeteer page that opens a user-supplied URL away from internal addresses.
 *
 * Every request (each redirect hop and iframe too) is checked with ssrfGuard BEFORE it leaves the browser. Cross-site
 * redirects and third-party scripts keep working as long as their host is public.
 * Chrome resolves DNS itself, so the address it really connected to is checked again afterwards: `assertClean()` throws
 * when any of them was internal, and the caller must then discard the result.
 */
import { resolveSafeTarget, isBlockedIp, SafeFetchError, SSRF_ERROR } from '../modules/ai-investigation/net/ssrfGuard.js';

/**
 * @param {import('puppeteer').Page} page a new page, before its first navigation
 * @param {{ blockedTypes?: string[], guard?: Function, isBlockedAddress?: Function }} [options] guard/isBlockedAddress are injectable for tests
 */
export async function attachSsrfGuard(page, { blockedTypes = [], guard = resolveSafeTarget, isBlockedAddress = isBlockedIp } = {}) {
  const hosts = new Map(); // origin -> Promise<boolean>
  let violation = null;

  const isAllowed = async (req) => {
    const url = new URL(req.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:' || url.href === 'about:blank') return true;
    if (blockedTypes.includes(req.resourceType())) return false;
    const key = `${url.origin}|${url.username}${url.password}`;
    if (!hosts.has(key)) hosts.set(key, guard(url.href).then(() => true, () => false));
    return hosts.get(key);
  };

  // Request interception is per page and does not cover WebSockets, WebRTC, or pages opened by the site, so those are switched off.
  await page.evaluateOnNewDocument(() => {
    const off = (name) => { try { Object.defineProperty(window, name, { value: undefined }); } catch { /* ignore */ } };
    ['WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'Worker', 'SharedWorker'].forEach(off);
    window.open = () => null;
  });
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    const allowed = await isAllowed(req).catch(() => false);
    if (req.isInterceptResolutionHandled()) return;
    await (allowed ? req.continue() : req.abort('blockedbyclient')).catch(() => {});
  });
  page.on('response', (res) => {
    const ip = res.remoteAddress()?.ip?.replace(/^\[|\]$/g, '');
    if (ip && isBlockedAddress(ip)) violation = new SafeFetchError(SSRF_ERROR.BLOCKED_ADDRESS, 'The page connected to a non-public address.');
  });

  return { assertClean() { if (violation) throw violation; } };
}

export default attachSsrfGuard;
