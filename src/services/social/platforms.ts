import sharp from 'sharp';
import { env } from '../../config/env';
import type { SocialPlatform } from '../../models';
import { FetchError, safeFetch } from '../newsAutomation/safeFetch';

/**
 * Official platform APIs only:
 *  - Facebook Page: Graph API  POST /{page-id}/feed   (permission pages_manage_posts)
 *  - Instagram professional account (linked to a Page): Graph API
 *      POST /{ig-user-id}/media → POST /{ig-user-id}/media_publish   (instagram_content_publish)
 *  - LinkedIn organisation page: Posts API  POST /rest/posts   (w_organization_social, Community
 *    Management API product approval required)
 * No scraping, no browser automation, no unofficial endpoints.
 */

export class PlatformError extends Error {
  constructor(
    message: string,
    public code: string,
    public opts: { httpStatus?: number; retryable?: boolean; outcomeUnknown?: boolean; reconnect?: boolean } = {},
  ) {
    super(message);
  }
}

export interface VerifiedAccount {
  externalId: string;
  name: string;
  pageId?: string;
  tokenExpiresAt?: Date | null;
}

export interface PublishInput {
  text: string; // final caption incl. hashtags (Facebook / Instagram)
  caption: string; // caption without hashtags (LinkedIn builds its own hashtag markup)
  hashtags: string[];
  link: string;
  imageUrl: string;
  title: string;
  description: string;
}

export interface PublishResult {
  externalId: string;
  url: string;
  containerId?: string;
}

const graph = (path: string) => `${env.META_GRAPH_BASE_URL.replace(/\/$/, '')}/${env.META_GRAPH_VERSION}/${path.replace(/^\//, '')}`;
const linkedin = (path: string) => `${env.LINKEDIN_API_BASE_URL.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;

/** Network errors where the connection was never made: nothing can have been published. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET_BEFORE_SEND', 'CERT_HAS_EXPIRED']);

/**
 * fetch with a timeout. `mutating` marks calls that create content: if such a call times out or the
 * connection drops, the platform may have published it, so the outcome is UNKNOWN and the post must
 * not be retried automatically (that is how duplicates happen).
 */
async function call(url: string, init: RequestInit, mutating: boolean): Promise<{ status: number; body: any; headers: Headers }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.SOCIAL_HTTP_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: controller.signal, redirect: 'error' });
  } catch (err: any) {
    const code = err?.cause?.code || err?.code || (err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR');
    const notSent = NOT_SENT.has(code);
    throw new PlatformError(
      code === 'TIMEOUT' || err?.name === 'AbortError' ? 'The platform did not answer in time.' : `Network error contacting the platform (${code}).`,
      code === 'TIMEOUT' || err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      { retryable: notSent || !mutating, outcomeUnknown: mutating && !notSent },
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body, headers: res.headers };
}

/* ---------------------------------------------------------------- Meta ---- */

/** Maps a Graph API error to a safe message. Never includes the token. */
function metaError(status: number, body: any): PlatformError {
  const e = body?.error || {};
  const code = Number(e.code);
  const msg = String(e.message || `HTTP ${status}`).replace(/access_token=[^&\s]+/g, 'access_token=***').slice(0, 400);
  if (code === 190 || code === 102) return new PlatformError(`Meta rejected the access token: ${msg}. Reconnect the account.`, 'TOKEN_INVALID', { httpStatus: status, reconnect: true });
  if (code === 10 || code === 200 || (code >= 200 && code < 300) || code === 3) {
    return new PlatformError(`Missing Meta permission: ${msg}`, 'PERMISSION_DENIED', { httpStatus: status, reconnect: true });
  }
  if ([4, 17, 32, 613, 80001, 80002].includes(code) || status === 429) return new PlatformError(`Meta rate limit reached: ${msg}`, 'RATE_LIMITED', { httpStatus: status, retryable: true });
  if (code === 1 || code === 2 || status >= 500) return new PlatformError(`Meta is temporarily unavailable: ${msg}`, 'PLATFORM_UNAVAILABLE', { httpStatus: status, retryable: true });
  if (code === 506) return new PlatformError(`Meta reports a duplicate post: ${msg}`, 'DUPLICATE', { httpStatus: status });
  return new PlatformError(`Meta refused the request: ${msg}`, 'PLATFORM_REJECTED', { httpStatus: status });
}

async function metaGet(path: string, token: string, params: Record<string, string> = {}) {
  const q = new URLSearchParams({ ...params, access_token: token });
  const r = await call(`${graph(path)}?${q}`, { method: 'GET' }, false);
  if (r.status >= 400 || r.body?.error) throw metaError(r.status, r.body);
  return r.body;
}

async function metaPost(path: string, token: string, params: Record<string, string>, mutating: boolean) {
  const r = await call(graph(path), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...params, access_token: token }) }, mutating);
  if (r.status >= 400 || r.body?.error) throw metaError(r.status, r.body);
  return r.body;
}

/**
 * Permissions each Meta flow needs (Page publishing via /{page}/feed; Instagram content publishing via
 * the Page-linked professional account). pages_show_list is only needed to turn a user token into a
 * Page token (me/accounts).
 */
export const META_REQUIRED_SCOPES: Record<'facebook' | 'instagram', string[]> = {
  facebook: ['pages_manage_posts', 'pages_read_engagement'],
  instagram: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'],
};

export interface MetaTokenInfo {
  type: string;
  isValid: boolean;
  /** null = never expires; undefined = unknown */
  expiresAt: Date | null | undefined;
  scopes: string[];
  profileId: string;
}

const appCredentials = () => (env.META_APP_ID && env.META_APP_SECRET ? `${env.META_APP_ID}|${env.META_APP_SECRET}` : '');

/** debug_token (needs META_APP_ID + META_APP_SECRET on the server). undefined when unavailable. */
export async function metaTokenInfo(token: string): Promise<MetaTokenInfo | undefined> {
  const app = appCredentials();
  if (!app) return undefined;
  try {
    const d = (await metaGet('debug_token', app, { input_token: token }))?.data || {};
    const exp = Number(d.expires_at || 0);
    return {
      type: String(d.type || ''),
      isValid: Boolean(d.is_valid),
      expiresAt: exp > 0 ? new Date(exp * 1000) : d.expires_at === 0 ? null : undefined,
      scopes: Array.isArray(d.scopes) ? d.scopes.map(String) : [],
      profileId: String(d.profile_id || ''),
    };
  } catch {
    return undefined;
  }
}

/** Fails with the exact missing permissions when the server can read the token's scopes. */
function assertScopes(info: MetaTokenInfo | undefined, required: string[]) {
  if (!info) return;
  if (!info.isValid) throw new PlatformError('Meta reports this access token as invalid or expired. Generate a new one and connect again.', 'TOKEN_INVALID', { reconnect: true });
  if (!info.scopes.length) return;
  const missing = required.filter((x) => !info.scopes.includes(x));
  if (missing.length) {
    throw new PlatformError(
      `The token is missing these Meta permissions: ${missing.join(', ')}. Generate a new token for the KHAREELAAL app with them granted, then connect again.`,
      'PERMISSION_DENIED',
      { reconnect: true },
    );
  }
}

/** GET without an access_token parameter (the OAuth token exchange authenticates with the app secret). */
async function metaGetNoToken(path: string, params: Record<string, string>) {
  const r = await call(`${graph(path)}?${new URLSearchParams(params)}`, { method: 'GET' }, false);
  if (r.status >= 400 || r.body?.error) throw metaError(r.status, r.body);
  return r.body;
}

/**
 * Accepts either a Page access token or a user access token and returns a Page token for `pageId`.
 * A user token (e.g. from Graph API Explorer) is first exchanged for a long-lived user token when the
 * app id/secret are configured; Page tokens obtained from a long-lived user token do not expire.
 * Tokens are never logged or returned to the browser.
 */
export async function resolveMetaPageToken(token: string, pageId: string): Promise<{ token: string; converted: boolean }> {
  const me = await metaGet('me', token, { fields: 'id,name,category' });
  if (me?.category) return { token, converted: false };
  let userToken = token;
  if (appCredentials()) {
    const ex = await metaGetNoToken('oauth/access_token', { grant_type: 'fb_exchange_token', client_id: env.META_APP_ID!, client_secret: env.META_APP_SECRET!, fb_exchange_token: token });
    if (ex?.access_token) userToken = String(ex.access_token);
  }
  const accounts = await metaGet('me/accounts', userToken, { fields: 'id,name,category,access_token', limit: '100' });
  const pages: { id: string; name: string; access_token?: string }[] = Array.isArray(accounts?.data) ? accounts.data : [];
  const page = pageId ? pages.find((p) => String(p.id) === pageId) : pages.length === 1 ? pages[0] : undefined;
  if (!page?.access_token) {
    const hint = pages.length ? `It can manage: ${pages.map((p) => `${p.name} (${p.id})`).join(', ').slice(0, 300)}.` : 'It cannot see any Page (pages_show_list not granted, or no Page selected when the token was generated).';
    throw new PlatformError(
      pageId
        ? `This user token has no access to Facebook Page ${pageId}. ${hint} Generate the token again, grant pages_show_list and select this Page.`
        : `This is a personal user token. ${hint} Enter the Facebook Page ID, or use a Page access token.`,
      pages.length || pageId ? 'PAGE_NOT_FOUND' : 'WRONG_TOKEN_TYPE',
      { reconnect: true },
    );
  }
  return { token: String(page.access_token), converted: true };
}

async function verifyFacebook(token: string, pageId: string): Promise<VerifiedAccount> {
  const me = await metaGet('me', token, { fields: 'id,name,category' });
  if (!me?.category) {
    throw new PlatformError('This is not a Page access token. Use the access token of the Facebook Page (not a personal user token).', 'WRONG_TOKEN_TYPE');
  }
  if (pageId && String(me.id) !== pageId) throw new PlatformError(`The token belongs to Page ${me.id}, not ${pageId}.`, 'ACCOUNT_MISMATCH');
  const info = await metaTokenInfo(token);
  assertScopes(info, META_REQUIRED_SCOPES.facebook);
  return { externalId: String(me.id), name: String(me.name || ''), tokenExpiresAt: info?.expiresAt };
}

async function verifyInstagram(token: string, igUserId: string): Promise<VerifiedAccount> {
  const page = await metaGet('me', token, { fields: 'id,name,category,instagram_business_account{id,username}' });
  if (!page?.category) throw new PlatformError('Use the access token of the Facebook Page that is linked to the Instagram professional account.', 'WRONG_TOKEN_TYPE');
  const ig = page.instagram_business_account;
  if (!ig?.id) {
    throw new PlatformError('No Instagram professional (Business/Creator) account is linked to this Facebook Page. Link it in Instagram settings → Account type → Professional, then in Meta Business Suite.', 'INSTAGRAM_NOT_LINKED');
  }
  if (igUserId && String(ig.id) !== igUserId) throw new PlatformError(`The linked Instagram account is ${ig.id}, not ${igUserId}.`, 'ACCOUNT_MISMATCH');
  const info = await metaTokenInfo(token);
  assertScopes(info, META_REQUIRED_SCOPES.instagram);
  return { externalId: String(ig.id), name: ig.username ? `@${ig.username}` : String(ig.id), pageId: String(page.id), tokenExpiresAt: info?.expiresAt };
}

async function publishFacebook(token: string, pageId: string, input: PublishInput): Promise<PublishResult> {
  const body = await metaPost(`${pageId}/feed`, token, { message: input.text, link: input.link }, true);
  const id = String(body?.id || '');
  if (!id) throw new PlatformError('Facebook returned no post id.', 'BAD_RESPONSE', { outcomeUnknown: true });
  return { externalId: id, url: `https://www.facebook.com/${id}` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const IG_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Instagram fetches the image itself and rejects anything that is not a public HTTPS JPEG of at most
 * 8 MB with an aspect ratio between 4:5 and 1.91:1. Checking first avoids broken posts and gives the
 * editor a clear reason instead of a generic Meta error.
 */
export async function checkInstagramImage(imageUrl: string): Promise<{ width: number; height: number; bytes: number }> {
  if (!imageUrl) throw new PlatformError('Instagram needs a JPEG image; this article has none usable.', 'NO_IMAGE');
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    throw new PlatformError('The Instagram image URL is not valid.', 'IMAGE_INVALID');
  }
  if (url.protocol !== 'https:') throw new PlatformError('The Instagram image must be served over HTTPS.', 'IMAGE_INVALID');
  let fetchUrl = imageUrl;
  if (env.NODE_ENV === 'test' && env.SOCIAL_TEST_IMAGE_ORIGIN) fetchUrl = `${env.SOCIAL_TEST_IMAGE_ORIGIN.replace(/\/$/, '')}${url.pathname}${url.search}`;
  let res;
  try {
    res = await safeFetch(fetchUrl, { timeoutMs: env.SOCIAL_HTTP_TIMEOUT_MS, maxBytes: IG_MAX_BYTES, headers: { Accept: 'image/jpeg,image/*' } });
  } catch (err) {
    if (err instanceof FetchError && err.code === 'TOO_LARGE') throw new PlatformError('The Instagram image is larger than 8 MB.', 'IMAGE_INVALID');
    if (err instanceof FetchError && ['INVALID_URL', 'BLOCKED_HOST', 'BAD_REDIRECT'].includes(err.code)) throw new PlatformError(`The Instagram image URL is not publicly reachable (${err.code}).`, 'IMAGE_INVALID');
    throw new PlatformError('The Instagram image could not be downloaded right now. It will be retried.', 'IMAGE_UNREACHABLE', { retryable: true });
  }
  if (res.status >= 500 || res.status === 429) throw new PlatformError(`The image host answered HTTP ${res.status}. It will be retried.`, 'IMAGE_UNREACHABLE', { retryable: true });
  if (res.status !== 200) throw new PlatformError(`The Instagram image is not publicly accessible (HTTP ${res.status}).`, 'IMAGE_INVALID');
  const buf = res.buffer;
  if (!(buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) throw new PlatformError('The Instagram image is not a JPEG (Instagram accepts JPEG only).', 'IMAGE_INVALID');
  let width = 0;
  let height = 0;
  try {
    const meta = await sharp(buf).metadata();
    width = meta.width || 0;
    height = meta.height || 0;
  } catch {
    throw new PlatformError('The Instagram image could not be read (damaged JPEG).', 'IMAGE_INVALID');
  }
  if (!width || !height) throw new PlatformError('The Instagram image has no readable dimensions.', 'IMAGE_INVALID');
  const ratio = width / height;
  if (ratio < 0.795 || ratio > 1.915) throw new PlatformError(`The Instagram image is ${width}×${height}; Instagram needs an aspect ratio between 4:5 and 1.91:1.`, 'IMAGE_INVALID');
  if (width < 320) throw new PlatformError(`The Instagram image is only ${width} px wide (minimum 320 px).`, 'IMAGE_INVALID');
  return { width, height, bytes: buf.length };
}

/**
 * Instagram: create a media container (safe to repeat: unused containers expire after 24 h), wait
 * until it is FINISHED, then publish it. A container can be published only once, so retrying the
 * publish step with the same container cannot create a second post.
 */
async function publishInstagram(token: string, igUserId: string, input: PublishInput, existingContainer?: string): Promise<PublishResult> {
  if (!input.imageUrl) throw new PlatformError('Instagram needs a JPEG image; this article has none usable.', 'NO_IMAGE');
  let containerId = existingContainer || '';
  if (!containerId) {
    await checkInstagramImage(input.imageUrl);
    const c = await metaPost(`${igUserId}/media`, token, { image_url: input.imageUrl, caption: input.text }, false);
    containerId = String(c?.id || '');
    if (!containerId) throw new PlatformError('Instagram returned no media container id.', 'BAD_RESPONSE', { retryable: true });
  }
  for (let i = 0; i < 6; i++) {
    const s = await metaGet(containerId, token, { fields: 'status_code' });
    if (s?.status_code === 'FINISHED') break;
    if (s?.status_code === 'PUBLISHED') throw new PlatformError('This Instagram container was already published. Check the account before retrying.', 'ALREADY_PUBLISHED', { outcomeUnknown: true });
    if (s?.status_code === 'ERROR' || s?.status_code === 'EXPIRED') {
      throw new PlatformError(`Instagram could not process the image (${s.status_code}). Use a JPEG between 4:5 and 1.91:1, under 8 MB.`, 'MEDIA_REJECTED');
    }
    if (i === 5) throw new PlatformError('Instagram is still processing the image. It will be retried.', 'MEDIA_NOT_READY', { retryable: true });
    await sleep(env.NODE_ENV === 'test' ? 50 : 2000);
  }
  let published: any;
  try {
    published = await metaPost(`${igUserId}/media_publish`, token, { creation_id: containerId }, true);
  } catch (err) {
    if (err instanceof PlatformError) (err as PlatformError & { containerId?: string }).containerId = containerId;
    throw err;
  }
  const mediaId = String(published?.id || '');
  if (!mediaId) throw new PlatformError('Instagram returned no media id.', 'BAD_RESPONSE', { outcomeUnknown: true });
  let url = '';
  try {
    url = String((await metaGet(mediaId, token, { fields: 'permalink' }))?.permalink || '');
  } catch {
    /* the post exists; the link is optional */
  }
  return { externalId: mediaId, url, containerId };
}

/* ------------------------------------------------------------ LinkedIn ---- */

function linkedinHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'LinkedIn-Version': env.LINKEDIN_API_VERSION,
    'X-Restli-Protocol-Version': '2.0.0',
    'Content-Type': 'application/json',
  };
}

function linkedinError(status: number, body: any): PlatformError {
  const msg = String(body?.message || `HTTP ${status}`).slice(0, 400);
  if (status === 401) return new PlatformError(`LinkedIn rejected the access token (expired or revoked): ${msg}. Reconnect the account.`, 'TOKEN_INVALID', { httpStatus: status, reconnect: true });
  if (status === 403) {
    return new PlatformError(`LinkedIn access required: ${msg}. Organisation posting needs the Community Management API product (w_organization_social) and an admin role on the Page.`, 'PERMISSION_DENIED', { httpStatus: status, reconnect: true });
  }
  if (status === 426 || /version/i.test(msg)) return new PlatformError(`LinkedIn API version ${env.LINKEDIN_API_VERSION} is not accepted: ${msg}. Set LINKEDIN_API_VERSION to a current version.`, 'VERSION_UNSUPPORTED', { httpStatus: status });
  if (status === 429) return new PlatformError(`LinkedIn rate limit reached: ${msg}`, 'RATE_LIMITED', { httpStatus: status, retryable: true });
  if (status >= 500) return new PlatformError(`LinkedIn is temporarily unavailable: ${msg}`, 'PLATFORM_UNAVAILABLE', { httpStatus: status, retryable: true });
  return new PlatformError(`LinkedIn refused the request: ${msg}`, 'PLATFORM_REJECTED', { httpStatus: status });
}

async function verifyLinkedIn(token: string, orgId: string): Promise<VerifiedAccount> {
  if (!/^\d{1,20}$/.test(orgId)) throw new PlatformError('Enter the numeric LinkedIn organisation id (from the Page admin URL).', 'BAD_INPUT');
  const r = await call(linkedin('rest/organizationAcls?q=roleAssignee&state=APPROVED'), { method: 'GET', headers: linkedinHeaders(token) }, false);
  if (r.status >= 400) throw linkedinError(r.status, r.body);
  const urn = `urn:li:organization:${orgId}`;
  const acl = (r.body?.elements || []).find((e: any) => e?.organization === urn && ['ADMINISTRATOR', 'CONTENT_ADMINISTRATOR'].includes(e?.role));
  if (!acl) throw new PlatformError('This LinkedIn member is not an administrator of that organisation page.', 'PERMISSION_DENIED', { reconnect: true });
  return { externalId: orgId, name: `LinkedIn organisation ${orgId}` };
}

/** LinkedIn "little text" format: reserved characters must be escaped; hashtags use the hashtag template. */
export function linkedinCommentary(caption: string, hashtags: string[]): string {
  const esc = (s: string) => s.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);
  const tags = hashtags.map((t) => `{hashtag|\\#|${esc(t)}}`).join(' ');
  return [esc(caption), tags].filter(Boolean).join('\n\n').slice(0, 2900);
}

async function publishLinkedIn(token: string, orgId: string, input: PublishInput): Promise<PublishResult> {
  const payload = {
    author: `urn:li:organization:${orgId}`,
    commentary: linkedinCommentary(input.caption, input.hashtags),
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    content: { article: { source: input.link, title: input.title.slice(0, 200), description: input.description.slice(0, 250) } },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };
  const r = await call(linkedin('rest/posts'), { method: 'POST', headers: linkedinHeaders(token), body: JSON.stringify(payload) }, true);
  if (r.status >= 400) throw linkedinError(r.status, r.body);
  const id = r.headers.get('x-restli-id') || r.headers.get('x-linkedin-id') || String(r.body?.id || '');
  if (!id) throw new PlatformError('LinkedIn returned no post id.', 'BAD_RESPONSE', { outcomeUnknown: true });
  return { externalId: id, url: `https://www.linkedin.com/feed/update/${encodeURIComponent(id)}` };
}

/* --------------------------------------------------------------- facade ---- */

export async function verifyAccount(platform: SocialPlatform, token: string, externalId: string): Promise<VerifiedAccount> {
  if (platform === 'facebook') return verifyFacebook(token, externalId);
  if (platform === 'instagram') return verifyInstagram(token, externalId);
  return verifyLinkedIn(token, externalId);
}

export async function publishToPlatform(
  platform: SocialPlatform,
  account: { externalId: string; pageId?: string },
  token: string,
  input: PublishInput,
  existingContainer?: string,
): Promise<PublishResult> {
  if (platform === 'facebook') return publishFacebook(token, account.externalId, input);
  if (platform === 'instagram') return publishInstagram(token, account.externalId, input, existingContainer);
  return publishLinkedIn(token, account.externalId, input);
}

/** What each platform needs; shown in the admin "Connected accounts" page. */
export const PLATFORM_REQUIREMENTS: Record<SocialPlatform, { label: string; idLabel: string; requirements: string[]; cost: string }> = {
  facebook: {
    label: 'Facebook Page',
    idLabel: 'Facebook Page ID (optional; read from the token)',
    requirements: [
      'A Facebook Page you administer (a personal profile cannot be used).',
      'A Meta app (developers.facebook.com, free) with Facebook Login; you must have a role on the app.',
      'A long-lived Page access token with pages_manage_posts and pages_read_engagement.',
      'Meta App Review is needed only if people without a role on the app will use it.',
    ],
    cost: 'Free (official Graph API).',
  },
  instagram: {
    label: 'Instagram professional account',
    idLabel: 'Instagram account ID (optional; read from the linked Page)',
    requirements: [
      'An Instagram Business or Creator account linked to the Facebook Page.',
      'The Page access token with instagram_basic and instagram_content_publish.',
      'Every post needs a JPEG image (4:5 to 1.91:1, max 8 MB); articles without a usable image are skipped.',
      'Meta limits API publishing per account per 24 hours (check content_publishing_limit).',
    ],
    cost: 'Free (official Graph API).',
  },
  linkedin: {
    label: 'LinkedIn organisation page',
    idLabel: 'LinkedIn organisation ID (numeric)',
    requirements: [
      'A LinkedIn Page you administer and a LinkedIn developer app verified by that Page.',
      'Approval for the Community Management API product (scope w_organization_social). LinkedIn reviews each request; it is free but not guaranteed.',
      'Member access tokens expire after 60 days and must be reconnected.',
    ],
    cost: 'Free API, but access requires LinkedIn approval.',
  },
};
