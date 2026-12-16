import type http from 'node:http';
import { FetchError } from './safeFetch';

/**
 * Turns a non-2xx feed response into a specific, actionable error. Only safe diagnostics are kept:
 * host, status, the CDN/firewall that answered and its reference id — never the full URL (API keys
 * may travel in query strings) and never response bodies beyond a short fingerprint.
 *
 * Permanent failures (access denied, not found) are flagged so the worker backs off for a day instead
 * of retrying every cycle; temporary ones (429, 5xx) are retried with exponential backoff.
 */

/** Recognises publisher firewall / CDN bot-protection pages. Exported for tests. */
export function detectBlocker(headers: http.IncomingHttpHeaders, body: string): { name: string; reference?: string } | null {
  const head = body.slice(0, 4000);
  const server = String(headers.server || '').toLowerCase();
  const timing = String(headers['server-timing'] || '').toLowerCase();
  if (/errors\.edgesuite\.net|akamai/i.test(head) || timing.includes('ak_p') || server.includes('akamai')) {
    const ref = head.match(/Reference&#32;&#35;([0-9a-z&#;.]+)|Reference\s*#\s*([0-9a-z.]+)/i);
    const reference = (ref?.[1] || ref?.[2] || '').replace(/&#46;/g, '.').replace(/&#\d+;/g, '').slice(0, 80) || undefined;
    return { name: 'Akamai CDN', reference };
  }
  if (server.includes('cloudflare') || headers['cf-ray'] || /cf-chl|challenge-platform|Attention Required!/i.test(head)) {
    return { name: 'Cloudflare', reference: String(headers['cf-ray'] || '').slice(0, 40) || undefined };
  }
  if (/captcha|are you a robot|bot detection|request blocked|web application firewall/i.test(head)) return { name: 'a web application firewall' };
  return null;
}

export function retryAfterSeconds(value: unknown): number | undefined {
  const s = String(value || '').trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  const d = Date.parse(s);
  return Number.isNaN(d) ? undefined : Math.max(0, Math.round((d - Date.now()) / 1000));
}

export function httpFailure(res: { status: number; headers: http.IncomingHttpHeaders; body: string }, host: string): FetchError {
  const { status, headers, body } = res;
  if (status === 401 || status === 403) {
    const blocker = detectBlocker(headers, body);
    const message = blocker
      ? `Access denied (HTTP ${status}) by ${host}'s ${blocker.name}: the publisher's firewall refuses automated requests${blocker.reference ? ` (reference ${blocker.reference})` : ''}. ` +
        'This is a publisher restriction; KHAREELAAL does not bypass it. Use another official feed, or ask the publisher to allow "KhareelaalNewsBot".'
      : `Access denied (HTTP ${status}) by ${host}. The feed needs permission or a login that this source is not configured with.`;
    return new FetchError(message, 'ACCESS_DENIED', status, undefined, true);
  }
  if (status === 404 || status === 410) {
    return new FetchError(`Feed not found (HTTP ${status}) at ${host}. The address may have changed; check the publisher's RSS page.`, 'NOT_FOUND', status, undefined, true);
  }
  if (status === 429) {
    const after = retryAfterSeconds(headers['retry-after']);
    return new FetchError(`Rate limited by ${host} (HTTP 429)${after ? `; retrying after ${after} s` : '; retrying later'}`, 'RATE_LIMITED', status, after);
  }
  if (status >= 500) {
    const after = retryAfterSeconds(headers['retry-after']);
    return new FetchError(`${host} has a server problem (HTTP ${status}); retrying automatically with backoff`, 'SERVER_ERROR', status, after);
  }
  return new FetchError(`The source answered HTTP ${status} (${host})`, 'HTTP_ERROR', status, undefined, status >= 400 && status < 500);
}

/** Human summary for each error code, shown next to the raw message in Admin. */
export const FEED_ERROR_HINTS: Record<string, string> = {
  ACCESS_DENIED: 'The publisher blocks automated access',
  NOT_FOUND: 'Feed address not found',
  RATE_LIMITED: 'Rate limited, will retry later',
  SERVER_ERROR: "Publisher's server error, will retry",
  TIMEOUT: 'The publisher did not answer in time, will retry',
  NETWORK_ERROR: 'Could not connect, will retry',
  EMPTY_RESPONSE: 'The publisher returned an empty response',
  NOT_A_FEED: 'Not an RSS/Atom feed',
  PARSE_ERROR: 'Invalid XML',
  UNSAFE_XML: 'Unsafe XML (DOCTYPE/ENTITY)',
  ROBOTS_DISALLOWED: 'robots.txt forbids automated access',
  ROBOTS_UNAVAILABLE: 'robots.txt unavailable, skipped this run',
  BAD_REDIRECT: 'Unsafe or broken redirect',
  TOO_LARGE: 'Response too large',
  BLOCKED_HOST: 'Address not allowed',
  INVALID_URL: 'Invalid URL',
  CONFIG_ERROR: 'Source configuration error',
  HTTP_ERROR: 'Unexpected HTTP status',
};
