import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { env } from '../../config/env';

/**
 * Outbound HTTP for news feeds/APIs, hardened against SSRF:
 *   - http/https only, no credentials in the URL, standard ports only (production);
 *   - every hostname is resolved by a custom `lookup` that refuses private, loopback, link-local,
 *     CGNAT, multicast and reserved addresses — checked at connect time, so DNS rebinding can't bypass it;
 *   - redirects are followed manually (max 3) and each hop is re-validated;
 *   - response size, total time and content are capped.
 * Error messages name the host only, never the full URL (API keys may travel in query strings).
 */

export class FetchError extends Error {
  constructor(
    message: string,
    public code: string,
    public status?: number,
    public retryAfterSeconds?: number,
    /** Permanent failures (403, 404, …) are not retried on every cycle; the source backs off for a day. */
    public permanent = false,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

/**
 * Honest, descriptive bot identity (never a browser imitation). The "KhareelaalNewsBot" token is what
 * robots.txt rules are matched against.
 */
export const FETCH_USER_AGENT = `KhareelaalNewsBot/1.1 (+${env.publicSiteUrl}; news headline discovery; respects robots.txt)`;
const MAX_REDIRECTS = 3;
/** Per-request time limit (override with NEWS_FETCH_TIMEOUT_MS, 1–60 s). */
const DEFAULT_TIMEOUT_MS = Math.min(60_000, Math.max(1000, Number(process.env.NEWS_FETCH_TIMEOUT_MS) || 15_000));
const DEFAULT_MAX_BYTES = 3 * 1024 * 1024;

/** Private-host access is only possible outside production, for the isolated test suite. */
function allowPrivate(): boolean {
  return !env.isProduction && process.env.NEWS_FETCH_ALLOW_PRIVATE_HOSTS === 'true';
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function isBlockedV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

function expandV6(ip: string): number[] | null {
  let addr = ip.toLowerCase().split('%')[0];
  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4)
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    addr = addr.replace(v4[1], `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`);
  }
  const [head, tail] = addr.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const fill = addr.includes('::') ? 8 - h.length - t.length : 0;
  const parts = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((p) => parseInt(p || '0', 16));
  return parts.length === 8 && parts.every((p) => Number.isFinite(p)) ? parts : null;
}

function isBlockedV6(ip: string): boolean {
  const p = expandV6(ip);
  if (!p) return true;
  const allZeroPrefix = (n: number) => p.slice(0, n).every((x) => x === 0);
  if (p.every((x) => x === 0)) return true; // ::
  if (allZeroPrefix(7) && p[7] === 1) return true; // ::1
  const embeddedV4 = () => `${p[6] >> 8}.${p[6] & 255}.${p[7] >> 8}.${p[7] & 255}`;
  if (allZeroPrefix(5) && p[5] === 0xffff) return isBlockedV4(embeddedV4()); // IPv4-mapped
  if (allZeroPrefix(6)) return isBlockedV4(embeddedV4()); // IPv4-compatible (deprecated)
  if (p[0] === 0x64 && p[1] === 0xff9b) return isBlockedV4(embeddedV4()); // NAT64
  if ((p[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((p[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((p[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((p[0] & 0xff00) === 0xff00) return true; // multicast
  if (p[0] === 0x2001 && p[1] === 0x0db8) return true; // documentation
  if (p[0] === 0x0100 && allZeroPrefix(0) && p[1] === 0 && p[2] === 0 && p[3] === 0) return true; // 100::/64 discard
  if (p[0] === 0x2002) return isBlockedV4(`${p[1] >> 8}.${p[1] & 255}.${p[2] >> 8}.${p[2] & 255}`); // 6to4
  return false;
}

/** True when the address must never be contacted (exported for tests). */
export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family === 6) return isBlockedV6(ip);
  return true;
}

/** Synchronous checks on the URL itself (used when a source is saved, and before every request). */
export function assertSafeUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError('The URL is not valid', 'INVALID_URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FetchError('Only http:// and https:// URLs are allowed', 'INVALID_URL');
  if (url.username || url.password) throw new FetchError('URLs with embedded credentials are not allowed', 'INVALID_URL');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new FetchError('The URL has no host', 'INVALID_URL');
  if (!allowPrivate()) {
    if (url.port && !['80', '443'].includes(url.port)) throw new FetchError('Only the standard ports 80 and 443 are allowed', 'BLOCKED_HOST');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !net.isIP(host)) {
      throw new FetchError(`The host ${host} is not allowed`, 'BLOCKED_HOST');
    }
    if (net.isIP(host) && isBlockedAddress(host)) throw new FetchError(`The address ${host} is not allowed`, 'BLOCKED_HOST');
  }
  return url;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/** dns.lookup wrapper that refuses blocked addresses. Handles both `all: true` and single-address callers. */
function guardedLookup(hostname: string, options: dns.LookupOptions | number, callback: LookupCb) {
  const opts: dns.LookupOptions = typeof options === 'number' ? { family: options } : { ...(options || {}) };
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    const list = addresses as dns.LookupAddress[];
    if (!allowPrivate()) {
      const bad = list.find((a) => isBlockedAddress(a.address));
      if (bad || !list.length) {
        const e = new FetchError(`The host ${hostname} resolves to a private or reserved address`, 'BLOCKED_HOST') as unknown as NodeJS.ErrnoException;
        return callback(e, '', 0);
      }
    }
    if (opts.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

/** Politeness: at least this many ms between two requests to the same host from this instance. */
const HOST_GAP_MS = 2000;
const lastHit = new Map<string, number>();
async function politeDelay(host: string): Promise<number> {
  const last = lastHit.get(host) || 0;
  const wait = last + HOST_GAP_MS - Date.now();
  lastHit.set(host, Math.max(Date.now(), last + HOST_GAP_MS));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  return Math.max(0, wait);
}

export interface SafeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** Raw bytes (for binary responses such as images). */
  buffer: Buffer;
  finalUrl: string;
}

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
}

function requestOnce(url: URL, options: SafeFetchOptions, deadline: number): Promise<SafeResponse> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new FetchError(`Timed out fetching ${url.hostname}`, 'TIMEOUT'));
    const req = lib.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup as unknown as typeof dns.lookup,
        headers: {
          'User-Agent': FETCH_USER_AGENT,
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json;q=0.9, */*;q=0.5',
          'Accept-Encoding': 'gzip, deflate, br',
          ...options.headers,
        },
        timeout: remaining,
      },
      (res) => {
        const max = options.maxBytes ?? DEFAULT_MAX_BYTES;
        const declared = Number(res.headers['content-length'] || 0);
        if (declared > max) {
          res.destroy();
          return reject(new FetchError(`The response from ${url.hostname} is too large`, 'TOO_LARGE', res.statusCode));
        }
        // 204/304 have no body even when the server repeats "Content-Encoding: gzip" (Global Voices does):
        // decompressing an empty body fails, so these never go through the decoder.
        if (res.statusCode === 204 || res.statusCode === 304) {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: '', buffer: Buffer.alloc(0), finalUrl: url.toString() }));
          res.on('error', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: '', buffer: Buffer.alloc(0), finalUrl: url.toString() }));
          return;
        }
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > max) {
            res.destroy();
            (stream as any).destroy?.();
            reject(new FetchError(`The response from ${url.hostname} is too large`, 'TOO_LARGE', res.statusCode));
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({ status: res.statusCode || 0, headers: res.headers, body: buffer.toString('utf8'), buffer, finalUrl: url.toString() });
        });
        stream.on('error', () => reject(new FetchError(`Could not read the response from ${url.hostname}`, 'READ_ERROR', res.statusCode)));
      },
    );
    req.on('timeout', () => req.destroy(new FetchError(`Timed out fetching ${url.hostname}`, 'TIMEOUT')));
    req.on('error', (err: any) => {
      if (err instanceof FetchError) return reject(err);
      if (err?.code === 'BLOCKED_HOST') return reject(err);
      reject(new FetchError(`Could not connect to ${url.hostname}${err?.code ? ` (${err.code})` : ''}`, 'NETWORK_ERROR'));
    });
    req.end();
  });
}

/** GET with SSRF protection, manual redirect validation, size/time limits. Non-2xx statuses are returned, not thrown. */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeResponse> {
  let deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let url = assertSafeUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // Our own politeness wait does not count against the publisher's response time.
    deadline += await politeDelay(url.host);
    const res = await requestOnce(url, options, deadline);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.location;
      if (!location) throw new FetchError(`Redirect without a location from ${url.hostname}`, 'BAD_REDIRECT', res.status);
      const next = assertSafeUrl(new URL(location, url).toString());
      if (url.protocol === 'https:' && next.protocol === 'http:') throw new FetchError(`Refused an https→http redirect from ${url.hostname}`, 'BAD_REDIRECT', res.status);
      url = next;
      continue;
    }
    return res;
  }
  throw new FetchError(`Too many redirects from ${url.hostname}`, 'BAD_REDIRECT');
}

/* ----------------------------------------------------------------------------
 * robots.txt — feeds are only read where the site does not forbid automated access.
 * ------------------------------------------------------------------------- */

interface RobotsRules {
  rules: { allow: boolean; path: string }[];
  fetchedAt: number;
}
const robotsCache = new Map<string, RobotsRules>();
const ROBOTS_TTL_MS = 12 * 3600_000;

/** Parses robots.txt and returns the rules for our agent (specific group wins over "*"). Exported for tests. */
export function parseRobots(text: string, agent = 'khareelaalnewsbot'): { allow: boolean; path: string }[] {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === 'allow' || key === 'disallow') && current) {
      lastWasAgent = false;
      if (key === 'disallow' && !value) continue; // empty Disallow = allow all
      current.rules.push({ allow: key === 'allow', path: value });
    } else {
      lastWasAgent = false;
    }
  }
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && agent.includes(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
  return chosen.flatMap((g) => g.rules);
}

function ruleMatches(rulePath: string, path: string): boolean {
  const anchored = rulePath.endsWith('$');
  const pattern = rulePath.replace(/\$$/, '').split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(path);
}

/** Longest matching rule wins; Allow wins ties (RFC 9309). */
export function robotsAllows(rules: { allow: boolean; path: string }[], path: string): boolean {
  let best: { allow: boolean; len: number } | null = null;
  for (const r of rules) {
    if (!ruleMatches(r.path, path)) continue;
    const len = r.path.length;
    if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
  }
  return best ? best.allow : true;
}

/**
 * Throws ROBOTS_DISALLOWED when the site's robots.txt forbids our agent from the URL.
 * A missing robots.txt (4xx) allows access; a server error makes us skip this run (RFC 9309 §2.3.1.4).
 */
export async function assertRobotsAllowed(rawUrl: string) {
  const url = assertSafeUrl(rawUrl);
  const origin = url.origin;
  let cached = robotsCache.get(origin);
  if (!cached || Date.now() - cached.fetchedAt > ROBOTS_TTL_MS) {
    let rules: { allow: boolean; path: string }[] = [];
    try {
      const res = await safeFetch(`${origin}/robots.txt`, { timeoutMs: 8000, maxBytes: 512 * 1024, headers: { Accept: 'text/plain' } });
      if (res.status >= 500) throw new FetchError(`robots.txt of ${url.hostname} is unavailable (${res.status}); skipping this run`, 'ROBOTS_UNAVAILABLE', res.status);
      if (res.status >= 200 && res.status < 300) rules = parseRobots(res.body);
    } catch (err) {
      if (err instanceof FetchError && (err.code === 'ROBOTS_UNAVAILABLE' || err.code === 'BLOCKED_HOST')) throw err;
      // RFC 9309: an unreachable robots.txt means "assume disallowed" for now. Keep the cause for diagnosis.
      const cause = err instanceof FetchError ? ` (${err.code === 'TIMEOUT' ? 'the site did not answer in time' : err.code === 'NETWORK_ERROR' ? err.message : err.code})` : '';
      throw new FetchError(`robots.txt of ${url.hostname} could not be read${cause}; skipping this run`, 'ROBOTS_UNAVAILABLE', undefined, undefined, false);
    }
    cached = { rules, fetchedAt: Date.now() };
    robotsCache.set(origin, cached);
  }
  if (!robotsAllows(cached.rules, url.pathname + url.search)) {
    throw new FetchError(`robots.txt of ${url.hostname} does not allow automated access to this feed`, 'ROBOTS_DISALLOWED');
  }
}

export function clearRobotsCache() {
  robotsCache.clear();
}
