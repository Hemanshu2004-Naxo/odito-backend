import { PUSH_REASONS as R } from './pushOutcome.js';

/**
 * A failed signed request in plain words: { code, title, message, steps, statusCode }.
 *
 * The codes in SITE_ACCESS_CODES all mean "Odito could not use the site, and nothing was changed there". They are shown
 * to the user as they are; a write that ends with one of them is a definite failure, never "maybe applied".
 */
export const SITE_ACCESS_CODES = Object.freeze(['SITE_BLOCKING_ODITO', 'SITE_CLOCK_WRONG', 'RECONNECT_REQUIRED', 'PLUGIN_NOT_ACTIVE', 'PLUGIN_REFUSED']);
export const isSiteAccessError = (error) => SITE_ACCESS_CODES.includes(error?.code);

const CLOCK = "Your site's clock is wrong";
const BLOCKED = 'Your site is blocking Odito';

/** Addresses Odito's requests come from (ODITO_OUTBOUND_IPS, comma-separated), for hosts that only allow-list by address. */
const outboundIps = () => String(process.env.ODITO_OUTBOUND_IPS || '').split(',').map((s) => s.trim()).filter(Boolean);

export function allowListSteps(siteUrl) {
  const base = String(siteUrl || '').replace(/\/+$/, '');
  const ips = outboundIps();
  return [
    'Open the settings of your firewall or security plugin (for example Wordfence, Cloudflare or your host\'s firewall).',
    `Allow requests to ${base}/wp-json/odito/v1/ and ${base}/wp-json/wp/v2/.`,
    ...(ips.length ? [`If it asks for an IP address, allow ${ips.join(', ')}.`] : []),
    'If a plugin turns off the WordPress REST API, allow it for Odito or turn that option off.',
    'Not sure where the block is? Send these steps to your hosting provider.',
  ];
}

function duration(seconds) {
  const s = Math.abs(seconds);
  const [n, unit] = s >= 7200 ? [Math.round(s / 3600), 'hour'] : s >= 90 ? [Math.round(s / 60), 'minute'] : [s, 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

const reconnect = () => ({
  code: 'RECONNECT_REQUIRED', statusCode: 409, title: 'WordPress needs to allow Odito again',
  message: 'Odito is no longer allowed to apply fixes on this site. An administrator must open Settings → Odito in WordPress and allow it again. Nothing was changed.',
  steps: ['Sign in to WordPress as an administrator.', 'Open Settings → Odito.', 'Click "Allow Odito to apply fixes", or connect the site again if it says it is not connected.'],
});

/** @param {{ reason: string, skewSeconds?: number|null }} outcome  @param {{ isWrite?: boolean, siteUrl?: string, detail?: string }} [context] */
export function describePushFailure({ reason, skewSeconds = null }, { isWrite = false, siteUrl = '', detail = null } = {}) {
  const maybeWritten = (message) => (isWrite ? { code: 'WRITE_FAILED', statusCode: 502, title: 'No clear answer from the site', message, steps: [] }
    : { code: 'SITE_UNREACHABLE', statusCode: 502, title: 'Your site could not be read', message, steps: [] });
  switch (reason) {
    case R.BLOCKED:
      return { code: 'SITE_BLOCKING_ODITO', statusCode: 502, title: BLOCKED, message: `${BLOCKED}: a firewall or security plugin refused the request before it reached the Odito plugin. Nothing was changed.`, steps: allowListSteps(siteUrl) };
    case R.REST_DISABLED:
      return { code: 'SITE_BLOCKING_ODITO', statusCode: 502, title: BLOCKED, message: `${BLOCKED}: its WordPress REST API is turned off or not reachable, and Odito needs it to apply fixes. Nothing was changed.`, steps: [...allowListSteps(siteUrl).slice(0, -1), 'In WordPress, open Settings → Permalinks, choose any option except "Plain", and save.'] };
    case R.CLOCK_SKEW:
      return { code: 'SITE_CLOCK_WRONG', statusCode: 409, title: CLOCK, message: `${CLOCK}${skewSeconds ? `: it is ${duration(skewSeconds)} ${skewSeconds > 0 ? 'ahead' : 'behind'}` : ''}. Odito's requests are only accepted within 5 minutes of the right time. Nothing was changed.`, steps: ['Ask your hosting provider to correct the server\'s clock (time synchronisation, NTP).', 'The time zone set in WordPress does not matter.'] };
    case R.UNKNOWN_KEY:
    case R.RECONNECT_REQUIRED:
      return reconnect();
    case R.PLUGIN_MISSING:
      return { code: 'PLUGIN_NOT_ACTIVE', statusCode: 409, title: 'The Odito plugin is not active', message: 'The Odito plugin is not active on this site. Activate it in WordPress under Plugins, then try again. Nothing was changed.', steps: [] };
    case R.TIMEOUT:
      return { code: 'TIMEOUT', statusCode: 504, title: 'Your site did not answer in time', message: 'The WordPress site took too long to respond. If it opens normally in your browser, its firewall may be blocking Odito.', steps: allowListSteps(siteUrl) };
    case R.CONNECTION_REFUSED:
      return { code: 'SITE_UNREACHABLE', statusCode: 502, title: 'Your site refused the connection', message: 'The WordPress site refused the connection. If it opens normally in your browser, its firewall may be blocking Odito.', steps: allowListSteps(siteUrl) };
    case R.SSL_ERROR:
      return { code: 'SSL_ERROR', statusCode: 502, title: 'SSL certificate problem', message: 'This site has an SSL/TLS certificate problem.', steps: [] };
    case R.REDIRECTED:
      return { code: 'SITE_REDIRECTS', statusCode: 422, title: 'Your site redirects', message: 'The site address redirects to a different address. Disconnect the Odito plugin and connect it again from the final address.', steps: [] };
    case R.URL_BLOCKED:
      return { code: 'SITE_URL_BLOCKED', statusCode: 400, title: 'This address cannot be used', message: 'This site address points to a private, local or reserved network address (or a non-standard port), so Odito will not connect to it.', steps: [] };
    case R.RATE_LIMITED:
      return { code: 'RATE_LIMITED', statusCode: 429, title: 'Too many requests', message: 'Odito made many requests to this site in the last minute. Try again shortly.', steps: [] };
    case R.PLUGIN_ERROR:
      return { code: 'PLUGIN_REFUSED', statusCode: 409, title: 'The Odito plugin refused the request', message: `The Odito plugin refused the request${detail ? ` (${detail})` : ''}. Nothing was changed.`, steps: [] };
    case R.UNEXPECTED_RESPONSE:
      return maybeWritten('The site answered, but not from the Odito plugin. A "checking your browser" page or a cache may be in the way.');
    case R.SERVER_ERROR:
      return maybeWritten('The WordPress site returned a server error. Please try again shortly.');
    default:
      return maybeWritten('The connection to the WordPress site was lost. Please try again shortly.');
  }
}

export default { SITE_ACCESS_CODES, isSiteAccessError, allowListSteps, describePushFailure };
