import { env } from '../../../config/env';
import type { ImageLicense } from '../../../models/shared';
import { FetchError, safeFetch } from '../safeFetch';

/**
 * Rights-cleared photo search for featured images.
 *
 * Only libraries whose licence can be checked for the exact file from the provider's own API are used:
 *   - Wikimedia Commons: per-file licence read from the file's extmetadata (CC0, public domain, CC BY, CC BY-SA only;
 *     NC / ND / GFDL-only / fair use / unknown / any "restrictions" such as personality or trademark rights are refused).
 *   - Pexels (PEXELS_API_KEY): every photo is under the Pexels License (free use, attribution appreciated).
 *   - Pixabay (PIXABAY_API_KEY): every image is under the Pixabay Content License (free use; images must be
 *     stored on our server, not hotlinked — we upload them to Cloudinary).
 *
 * Deliberately NOT used: Google Images (a search interface, not a licence); Openverse (aggregated licence data it
 * does not guarantee); Unsplash (its API terms require hotlinking images.unsplash.com and this site serves images
 * only from Cloudinary); news-agency photos.
 */

export type LicensedProvider = 'wikimedia' | 'pexels' | 'pixabay';

export interface LicensedCandidate {
  provider: LicensedProvider;
  downloadUrl: string;
  originalUrl: string;
  sourcePage: string;
  title: string;
  creator: string;
  width: number;
  height: number;
  licenseName: string;
  licenseUrl: string;
  license: ImageLicense;
  attributionRequired: boolean;
  /** Ready-to-print credit line, e.g. "Aman Gupta / Wikimedia Commons (CC BY-SA 3.0)". */
  credit: string;
  copyrightStatus: string;
  /** Text the relevance check runs against (title, description, categories, tags). */
  matchText: string;
  evidence: Record<string, unknown>;
}

export class ImageSearchError extends Error {
  constructor(
    message: string,
    public code: string,
    public transient = false,
  ) {
    super(message);
  }
}

const STOPWORDS = new Set(
  'a an the of in on at to for from by with and or is are was were be been as its it this that these those into over after before under about photo image picture file stock news india indian new says said will would can could has have had not no more most during between per via than'.split(
    ' ',
  ),
);

/** 2-5 distinctive lower-case English keywords from free text (non-Latin words and stop-words removed). */
export function keywords(text: string, max = 5): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw) || /^\d+$/.test(raw) || out.includes(raw)) continue;
    out.push(raw);
    if (out.length >= max) break;
  }
  return out;
}

/** Share of the query keywords found in the candidate's own description (0–1) and the raw match count. */
export function relevance(query: string[], text: string): { score: number; matches: number } {
  const hay = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  const matches = query.filter((k) => hay.includes(` ${k} `) || hay.includes(` ${k}s `)).length;
  return { score: query.length ? matches / query.length : 0, matches };
}

/** Minimum relevance: at least two matched keywords (or every keyword when the query has only one). */
export function isRelevant(query: string[], text: string): boolean {
  const { matches } = relevance(query, text);
  return matches >= Math.min(2, query.length) && matches > 0;
}

const MIN_WIDTH = 1200;
const MIN_ASPECT = 1.25; // landscape only

function stripHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<any> {
  let res;
  try {
    res = await safeFetch(url, { timeoutMs: env.IMAGE_HTTP_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024, headers: { Accept: 'application/json', ...headers } });
  } catch (err) {
    if (err instanceof FetchError) throw new ImageSearchError(err.message, err.code, ['TIMEOUT', 'NETWORK_ERROR', 'READ_ERROR'].includes(err.code));
    throw err;
  }
  if (res.status === 401 || res.status === 403) throw new ImageSearchError(`The image library refused the request (HTTP ${res.status}): check the API key.`, 'AUTH_FAILED');
  if (res.status === 429) throw new ImageSearchError('The image library rate limit was reached.', 'RATE_LIMITED', true);
  if (res.status >= 500) throw new ImageSearchError(`The image library had a server error (HTTP ${res.status}).`, 'UPSTREAM_ERROR', true);
  if (res.status !== 200) throw new ImageSearchError(`Unexpected HTTP ${res.status} from the image library.`, 'BAD_STATUS');
  try {
    return JSON.parse(res.body);
  } catch {
    throw new ImageSearchError('The image library returned invalid JSON.', 'INVALID_RESPONSE');
  }
}

/* ---------------- Wikimedia Commons (per-file licence check) ---------------- */

/** Licence codes from Commons extmetadata.License that permit commercial reuse with modification (cropping). */
export function classifyCommonsLicense(meta: Record<string, { value?: unknown } | undefined>): { ok: boolean; reason: string; license: ImageLicense; name: string; url: string; attribution: boolean } {
  const code = String(meta.License?.value || '').toLowerCase().trim();
  const name = stripHtml(meta.LicenseShortName?.value) || code;
  const url = String(meta.LicenseUrl?.value || '');
  const restrictions = String(meta.Restrictions?.value || '').trim();
  const attribution = String(meta.AttributionRequired?.value || '').toLowerCase() === 'true';
  const refuse = (reason: string) => ({ ok: false, reason, license: '' as ImageLicense, name, url, attribution });
  if (restrictions) return refuse(`Usage restrictions on the file (${restrictions})`);
  if (!code) return refuse('No machine-readable licence on the file page');
  if (/(^|-)nc(-|$)|(^|-)nd(-|$)|fair|non-free|nonfree/.test(code)) return refuse(`Licence ${name} does not allow commercial reuse or modification`);
  if (code === 'cc0' || code.startsWith('cc-zero') || code.startsWith('pd') || code === 'public domain') {
    return { ok: true, reason: '', license: 'public_domain', name, url, attribution: false };
  }
  if (/^cc-by(-sa)?-\d/.test(code)) return { ok: true, reason: '', license: 'creative_commons', name, url, attribution: true };
  return refuse(`Licence ${name || code} is not on the allowed list (CC0, public domain, CC BY, CC BY-SA)`);
}

export async function searchWikimedia(terms: string[], limit = 20): Promise<{ candidates: LicensedCandidate[]; rejected: string[] }> {
  const q = `${terms.join(' ')} filetype:bitmap`;
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'search',
    gsrsearch: q,
    gsrnamespace: '6',
    gsrlimit: String(limit),
    prop: 'imageinfo',
    iiprop: 'url|size|mime|extmetadata',
    iiurlwidth: '1600',
    iiextmetadatafilter: 'LicenseShortName|License|LicenseUrl|Artist|Credit|AttributionRequired|UsageTerms|Restrictions|Copyrighted|ImageDescription|ObjectName|Categories',
  });
  const j = await getJson(`${env.WIKIMEDIA_API_URL}?${params}`);
  if (j?.error) {
    const busy = /too-busy|ratelimit|maxlag/.test(String(j.error.code || ''));
    throw new ImageSearchError(`Wikimedia Commons: ${String(j.error.info || j.error.code).slice(0, 200)}`, busy ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', busy);
  }
  const pages: any[] = j?.query?.pages || [];
  const candidates: LicensedCandidate[] = [];
  const rejected: string[] = [];
  for (const p of pages.sort((a, b) => (a.index || 0) - (b.index || 0))) {
    const info = p.imageinfo?.[0];
    if (!info) continue;
    const meta = info.extmetadata || {};
    const title = String(p.title || '').replace(/^File:/, '');
    if (!/^image\/(jpeg|png|webp)$/.test(String(info.mime))) continue;
    if (info.width < MIN_WIDTH || info.width / info.height < MIN_ASPECT) {
      rejected.push(`${title}: not a large landscape image (${info.width}×${info.height})`);
      continue;
    }
    const lic = classifyCommonsLicense(meta);
    if (!lic.ok) {
      rejected.push(`${title}: ${lic.reason}`);
      continue;
    }
    const creator = stripHtml(meta.Artist?.value).slice(0, 120) || 'Unknown author';
    const desc = stripHtml(meta.ImageDescription?.value);
    const sourcePage = String(info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(String(p.title))}`);
    candidates.push({
      provider: 'wikimedia',
      downloadUrl: String(info.thumburl || info.url),
      originalUrl: String(info.url),
      sourcePage,
      title,
      creator,
      width: Number(info.thumbwidth || info.width),
      height: Number(info.thumbheight || info.height),
      licenseName: lic.name,
      licenseUrl: lic.url,
      license: lic.license,
      attributionRequired: lic.attribution,
      credit: lic.license === 'public_domain' ? `${creator} / Wikimedia Commons (${lic.name})` : `${creator} / Wikimedia Commons (${lic.name})`,
      copyrightStatus: lic.license === 'public_domain' ? `${lic.name}: no copyright restrictions` : `${lic.name}: reuse and adaptation allowed with attribution${/sa/i.test(lic.name) ? '; adaptations under the same licence' : ''}`,
      matchText: `${title} ${stripHtml(meta.ObjectName?.value)} ${desc} ${String(meta.Categories?.value || '').replace(/\|/g, ' ')}`,
      evidence: {
        License: meta.License?.value,
        LicenseShortName: meta.LicenseShortName?.value,
        LicenseUrl: meta.LicenseUrl?.value,
        UsageTerms: meta.UsageTerms?.value,
        AttributionRequired: meta.AttributionRequired?.value,
        Restrictions: meta.Restrictions?.value,
        Copyrighted: meta.Copyrighted?.value,
        Artist: creator,
        checkedAt: new Date().toISOString(),
      },
    });
  }
  return { candidates, rejected };
}

/* ---------------- Pexels ---------------- */

export async function searchPexels(terms: string[]): Promise<{ candidates: LicensedCandidate[]; rejected: string[] }> {
  if (!env.PEXELS_API_KEY) throw new ImageSearchError('Pexels is not configured (PEXELS_API_KEY).', 'NOT_CONFIGURED');
  const params = new URLSearchParams({ query: terms.join(' '), orientation: 'landscape', size: 'large', per_page: '20' });
  const j = await getJson(`${env.PEXELS_API_URL}?${params}`, { Authorization: env.PEXELS_API_KEY });
  const candidates: LicensedCandidate[] = [];
  const rejected: string[] = [];
  for (const p of (j?.photos || []) as any[]) {
    if (p.width < MIN_WIDTH || p.width / p.height < MIN_ASPECT) {
      rejected.push(`Pexels ${p.id}: not a large landscape image`);
      continue;
    }
    const creator = String(p.photographer || 'Pexels photographer').slice(0, 120);
    candidates.push({
      provider: 'pexels',
      downloadUrl: String(p.src?.large2x || p.src?.original),
      originalUrl: String(p.src?.original || ''),
      sourcePage: String(p.url),
      title: String(p.alt || `Pexels photo ${p.id}`),
      creator,
      width: Number(p.width),
      height: Number(p.height),
      licenseName: 'Pexels License',
      licenseUrl: 'https://www.pexels.com/license/',
      license: 'licensed',
      attributionRequired: false,
      credit: `${creator} / Pexels`,
      copyrightStatus: 'Pexels License: free to use and modify; attribution appreciated; do not imply endorsement by identifiable people',
      matchText: `${p.alt || ''} ${String(p.url || '').split('/').filter(Boolean).pop() || ''}`.replace(/-/g, ' '),
      evidence: { license: 'Pexels License', licenseUrl: 'https://www.pexels.com/license/', id: p.id, photographer: creator, photographerUrl: p.photographer_url, checkedAt: new Date().toISOString() },
    });
  }
  return { candidates, rejected };
}

/* ---------------- Pixabay ---------------- */

export async function searchPixabay(terms: string[]): Promise<{ candidates: LicensedCandidate[]; rejected: string[] }> {
  if (!env.PIXABAY_API_KEY) throw new ImageSearchError('Pixabay is not configured (PIXABAY_API_KEY).', 'NOT_CONFIGURED');
  const params = new URLSearchParams({ key: env.PIXABAY_API_KEY, q: terms.join(' ').slice(0, 100), image_type: 'photo', orientation: 'horizontal', safesearch: 'true', min_width: String(MIN_WIDTH), per_page: '20' });
  const j = await getJson(`${env.PIXABAY_API_URL}?${params}`);
  const candidates: LicensedCandidate[] = [];
  const rejected: string[] = [];
  for (const h of (j?.hits || []) as any[]) {
    if (h.imageWidth / h.imageHeight < MIN_ASPECT) {
      rejected.push(`Pixabay ${h.id}: not landscape`);
      continue;
    }
    const creator = String(h.user || 'Pixabay contributor').slice(0, 120);
    candidates.push({
      provider: 'pixabay',
      downloadUrl: String(h.largeImageURL),
      originalUrl: String(h.largeImageURL),
      sourcePage: String(h.pageURL),
      title: String(h.tags || `Pixabay image ${h.id}`),
      creator,
      width: 1280,
      height: Math.round((1280 * h.imageHeight) / h.imageWidth),
      licenseName: 'Pixabay Content License',
      licenseUrl: 'https://pixabay.com/service/license-summary/',
      license: 'licensed',
      attributionRequired: false,
      credit: `${creator} / Pixabay`,
      copyrightStatus: 'Pixabay Content License: free to use and modify; no standalone redistribution; depicted brands/people not endorsed',
      matchText: String(h.tags || '').replace(/,/g, ' '),
      evidence: { license: 'Pixabay Content License', licenseUrl: 'https://pixabay.com/service/license-summary/', id: h.id, user: creator, checkedAt: new Date().toISOString() },
    });
  }
  return { candidates, rejected };
}

/** Commons search is often briefly "too busy" for anonymous clients: one polite retry after a pause. */
async function searchWikimediaWithRetry(terms: string[]) {
  try {
    return await searchWikimedia(terms);
  } catch (err) {
    if (!(err instanceof ImageSearchError) || !err.transient) throw err;
    await new Promise((r) => setTimeout(r, env.NODE_ENV === 'test' ? 200 : 4000));
    return searchWikimedia(terms);
  }
}

export const LICENSED_SEARCH: Record<LicensedProvider, (terms: string[]) => Promise<{ candidates: LicensedCandidate[]; rejected: string[] }>> = {
  wikimedia: searchWikimediaWithRetry,
  pexels: searchPexels,
  pixabay: searchPixabay,
};

export function licensedProviderConfigured(p: string): boolean {
  if (p === 'wikimedia') return true;
  if (p === 'pexels') return Boolean(env.PEXELS_API_KEY);
  if (p === 'pixabay') return Boolean(env.PIXABAY_API_KEY);
  return false;
}
