/**
 * pinnedProxy — the only way a browser that shows an untrusted page may reach the network.
 *
 * Request interception does not see everything Chrome does (WebSockets, for one), and Chrome resolves names itself, so a name that changes
 * its address between our check and its connection could reach an internal host. Behind this proxy Chrome never connects anywhere: for every
 * connection the proxy resolves the name, refuses anything that is not public, and connects to exactly the address it checked.
 *
 * One proxy per page, on 127.0.0.1 with a random port, closed with the page. It also ends endless downloads: past `maxBytes` everything stops.
 */
import http from 'node:http';
import net from 'node:net';
import { resolveSafeTarget } from './ssrfGuard.js';

const HOP = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade']);
const bare = (h) => h.replace(/^\[|\]$/g, '');

export async function createPinnedProxy({ guard = resolveSafeTarget, maxBytes = 16 * 1024 * 1024 } = {}) {
  const sockets = new Set();
  const refused = [];
  let bytes = 0;
  let closed = false;
  const track = (s) => { sockets.add(s); s.on('error', () => s.destroy()); s.on('close', () => sockets.delete(s)); if (closed) s.destroy(); return s; };
  const stop = () => { closed = true; for (const s of sockets) s.destroy(); };
  const count = (chunk) => { bytes += chunk.length; if (bytes > maxBytes) stop(); };
  const refuse = (target) => { if (refused.length < 25) refused.push(String(target).slice(0, 200)); };
  /** The checked address, or null. The connection below uses it as it is; the name is never resolved again. */
  const check = async (url) => {
    if (closed) return null;
    try { const t = await guard(url); return { host: t.address || bare(new URL(url).hostname), family: t.family }; } catch { refuse(url); return null; }
  };

  const server = http.createServer(async (req, res) => {
    const deny = (status) => { res.writeHead(status); res.end(); };
    let url;
    try { url = new URL(req.url); } catch { return deny(400); }
    if (url.protocol !== 'http:') return deny(403);
    const target = await check(url.href);
    if (!target) return deny(403);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
    const out = http.request({ host: target.host, family: target.family, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host }, agent: false }, (r) => {
      res.writeHead(r.statusCode, Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k))));
      r.on('data', count);
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
    out.on('socket', track);
    out.on('error', () => { if (res.headersSent) res.destroy(); else deny(502); });
    res.on('close', () => out.destroy());
    req.pipe(out);
    return undefined;
  });

  // HTTPS and every WebSocket: "CONNECT name:port". TLS stays between Chrome and the site, so certificates are checked as usual.
  server.on('connect', async (req, client, head) => {
    track(client);
    const deny = () => client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    let url;
    try { url = new URL(`${/:80$/.test(req.url) ? 'http' : 'https'}://${req.url}`); } catch { return deny(); }
    const target = await check(url.href);
    if (!target) return deny();
    const remote = track(net.connect({ host: target.host, family: target.family, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80) }));
    remote.once('connect', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) remote.write(head); remote.pipe(client); client.pipe(remote); });
    remote.on('data', count);
    remote.on('close', () => client.destroy());
    client.on('close', () => remote.destroy());
    return undefined;
  });
  server.on('connection', track);
  server.on('clientError', (_e, s) => s.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  server.unref();

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stats: () => ({ bytes, stopped: closed, refused: [...refused] }),
    close: () => new Promise((resolve) => { stop(); server.close(() => resolve()); }),
  };
}

export default { createPinnedProxy };
