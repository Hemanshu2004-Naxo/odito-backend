/**
 * launchUntrustedBrowser — starts Chrome for pages whose URL came from a user.
 *
 * Chrome's preloading (speculation rules: prefetch and prerender) sends requests that Puppeteer's request interception
 * never sees, so a page could use it to reach internal addresses. No launch flag or DevTools command turns it off;
 * the profile preference below does. The throwaway profile is deleted when the browser goes away.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';

const PREDICTION_NEVER = 2;

export async function launchUntrustedBrowser(options = {}, { launch = (o) => puppeteer.launch(o) } = {}) {
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'odito-chrome-'));
  const cleanup = () => fs.promises.rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  try {
    await fs.promises.mkdir(path.join(userDataDir, 'Default'));
    await fs.promises.writeFile(
      path.join(userDataDir, 'Default', 'Preferences'),
      JSON.stringify({ net: { network_prediction_options: PREDICTION_NEVER } })
    );
    const browser = await launch({ ...options, userDataDir });
    browser.on('disconnected', cleanup);
    return browser;
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export default launchUntrustedBrowser;
