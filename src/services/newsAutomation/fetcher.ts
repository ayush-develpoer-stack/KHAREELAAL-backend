import os from 'node:os';
import { NewsItemModel, NewsSourceModel, SourceFetchLogModel, type NewsSourceDocument } from '../../models';
import { logger } from '../../utils/logger';
import { normalizeTitle, normalizeUrl, titleSimilarity } from './dedupe';
import { FeedParseError, parseFeedXml, parseJsonApi, type FeedFormat, type ParsedFeedItem } from './feedParser';
import { FEED_ERROR_HINTS, httpFailure } from './feedHealth';
import { assertRobotsAllowed, FetchError, safeFetch } from './safeFetch';
import { GENERATION_RIGHTS, type SourceRights } from '../../models/NewsSource';
import { detectSensitivity } from './sensitivity';
import { getAutomationSettings, type AutomationSettingsDoc } from './settings';
import { raiseAlert } from './alerts';
import { activeCategories, classifyStory } from './topics';

/** A story carried by this many distinct sources within BREAKING_WINDOW_MS is flagged as a breaking candidate. */
const BREAKING_SOURCES = 3;
const BREAKING_WINDOW_MS = 3 * 3600_000;

export const WORKER_ID = `${os.hostname()}:${process.pid}`;
const SOURCE_LOCK_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 24 * 3600_000;
/** After this many failures in a row a source is auto-paused: one probe every AUTO_PAUSE_PROBE_MS, one alert. */
export const AUTO_PAUSE_AFTER_FAILURES = 10;
export const AUTO_PAUSE_PROBE_MS = 6 * 3600_000;

/** Only env vars with this prefix may be referenced by a source (an admin can never point a feed at JWT_SECRET). */
export const API_KEY_ENV_PATTERN = /^NEWS_API_KEY_[A-Z0-9_]{1,60}$/;

export interface FetchOutcome {
  status: 'success' | 'not_modified' | 'error' | 'skipped';
  itemsFound: number;
  itemsNew: number;
  itemsDuplicate: number;
  error?: string;
  errorCode?: string;
  httpStatus?: number;
}

function buildRequest(source: NewsSourceDocument): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  if (source.etag) headers['If-None-Match'] = source.etag;
  if (source.lastModified) headers['If-Modified-Since'] = source.lastModified;
  let url = source.feedUrl;
  const cfg = source.apiConfig;
  if (source.type === 'json_api' && cfg?.apiKeyIn && cfg.apiKeyIn !== 'none') {
    const varName = cfg.apiKeyEnvVar || '';
    if (!API_KEY_ENV_PATTERN.test(varName)) throw new FetchError('The API key variable name must look like NEWS_API_KEY_<NAME>', 'CONFIG_ERROR');
    const key = process.env[varName];
    if (!key) throw new FetchError(`${varName} is not set on the server`, 'CONFIG_ERROR');
    if (cfg.apiKeyIn === 'header') headers[cfg.apiKeyName || 'X-Api-Key'] = key;
    else {
      const u = new URL(url);
      u.searchParams.set(cfg.apiKeyName || 'apiKey', key);
      url = u.toString();
    }
  }
  if (source.type === 'json_api') headers.Accept = 'application/json';
  return { url, headers };
}

/** Parses a fetched body; returns the format, the raw entry count and the usable items (title + http(s) link). */
export function parseFeed(source: Pick<NewsSourceDocument, 'type' | 'apiConfig'>, body: string): { format: FeedFormat; title: string; entries: number; items: ParsedFeedItem[] } {
  const parsed = source.type === 'json_api' ? parseJsonApi(body, source.apiConfig || {}) : parseFeedXml(body);
  return { format: parsed.format, title: parsed.title, entries: parsed.items.length, items: parsed.items.filter((it) => it.title && /^https?:\/\//i.test(it.url)) };
}

/** Parses a fetched body for a source (usable items only). */
export function parseBody(source: Pick<NewsSourceDocument, 'type' | 'apiConfig'>, body: string): ParsedFeedItem[] {
  return parseFeed(source, body).items;
}

/** Rights check used by the feed test: does the configuration let AI write from this source? */
export function rightsCheck(rightsMode: SourceRights | undefined, licenseReference?: string) {
  const mode = rightsMode || 'metadata_only';
  const generationAllowed = (GENERATION_RIGHTS as readonly string[]).includes(mode);
  if (mode === 'licensed' && !licenseReference?.trim()) return { mode, valid: false, generationAllowed: false, message: 'Licensed sources need a licence/agreement reference.' };
  const message =
    mode === 'official_public'
      ? 'Official public information: AI may write original articles from it (attribution required).'
      : mode === 'licensed'
        ? 'Licensed: AI may write original articles within the licence terms.'
        : mode === 'permission_pending'
          ? 'Permission pending: stories are discovered for editors, but no AI article is written until reuse rights are confirmed.'
          : 'Headline discovery only: stories are discovered for editors; no AI article is written from this source alone.';
  return { mode, valid: true, generationAllowed, message };
}

export interface FeedTestResult {
  ok: boolean;
  code: string;
  message: string;
  hint: string;
  httpStatus?: number;
  contentType: string;
  format?: FeedFormat;
  feedTitle: string;
  validFeed: boolean;
  empty: boolean;
  entries: number;
  itemsFound: number;
  sample: ParsedFeedItem[];
  rights: ReturnType<typeof rightsCheck>;
  durationMs: number;
  checkedAt: Date;
}

/**
 * Genuine backend feed test (admin "Test feed"). Never stores stories. "ok" requires a 2xx answer, a
 * parseable feed, at least one usable item (or a valid but currently empty feed) and a valid rights
 * configuration: an HTTP 200 alone is never reported as success. URL/configuration errors still throw (400).
 */
export async function testFeed(
  source: Pick<NewsSourceDocument, 'type' | 'apiConfig' | 'feedUrl'> & { rightsMode?: SourceRights; licenseReference?: string },
): Promise<FeedTestResult> {
  const started = Date.now();
  const rights = rightsCheck(source.rightsMode, source.licenseReference);
  const base = { contentType: '', feedTitle: '', validFeed: false, empty: false, entries: 0, itemsFound: 0, sample: [] as ParsedFeedItem[], rights, checkedAt: new Date() };
  const fail = (code: string, message: string, extra: Partial<FeedTestResult> = {}): FeedTestResult => ({
    ...base,
    ok: false,
    code,
    message,
    hint: FEED_ERROR_HINTS[code] || 'Feed test failed',
    durationMs: Date.now() - started,
    ...extra,
  });
  const { url, headers } = buildRequest({ ...source, etag: '', lastModified: '' } as NewsSourceDocument); // CONFIG_ERROR throws (400)
  let res;
  try {
    await assertRobotsAllowed(source.feedUrl);
    res = await safeFetch(url, { headers });
  } catch (err) {
    if (err instanceof FetchError && !['BLOCKED_HOST', 'INVALID_URL', 'CONFIG_ERROR'].includes(err.code)) return fail(err.code, err.message, { httpStatus: err.status });
    throw err;
  }
  const host = new URL(url).hostname;
  const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (res.status < 200 || res.status >= 300) {
    const fe = httpFailure(res, host);
    return fail(fe.code, fe.message, { httpStatus: res.status, contentType });
  }
  try {
    const parsed = parseFeed(source, res.body);
    const empty = parsed.entries === 0;
    const common = { httpStatus: res.status, contentType, format: parsed.format, feedTitle: parsed.title, validFeed: true, empty, entries: parsed.entries, itemsFound: parsed.items.length, sample: parsed.items.slice(0, 5).map(({ imageUrl: _image, ...rest }) => rest) };
    if (!empty && parsed.items.length === 0) return fail('NO_USABLE_ITEMS', `The feed has ${parsed.entries} entries, but none has both a title and an http(s) link.`, common);
    if (!rights.valid) return fail('RIGHTS_INVALID', rights.message, common);
    return {
      ...base,
      ...common,
      ok: true,
      code: empty ? 'EMPTY_FEED' : 'OK',
      message: empty ? 'Valid feed, but it currently has no items.' : `Valid ${parsed.format.toUpperCase()} feed: ${parsed.items.length} usable item${parsed.items.length === 1 ? '' : 's'}.`,
      hint: empty ? 'Valid but currently empty' : 'Feed works',
      durationMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof FeedParseError) return fail(err.code, err.message, { httpStatus: res.status, contentType });
    throw err;
  }
}

/** Backwards-compatible preview (the earlier API shape); throws on failure. */
export async function previewSource(source: Pick<NewsSourceDocument, 'type' | 'apiConfig' | 'feedUrl' | 'etag' | 'lastModified'>) {
  const r = await testFeed(source);
  if (!r.ok && !r.validFeed) throw new FetchError(r.message, r.code, r.httpStatus);
  return { httpStatus: r.httpStatus, itemsFound: r.itemsFound, sample: r.sample };
}

/**
 * Stores one feed item unless it is a duplicate. Returns 'new', 'duplicate' or 'exists'.
 *  - exact duplicate (same normalised URL): not stored again ('exists');
 *  - near-identical headline from the duplicate window: stored as status "duplicate" in the same cluster;
 *  - related headline (same story from another outlet): stored as "duplicate", joins the cluster, and
 *    strengthens the cluster's corroboration count.
 */
export async function ingestItem(source: NewsSourceDocument, item: ParsedFeedItem, settings: AutomationSettingsDoc): Promise<'new' | 'duplicate' | 'exists'> {
  const normalizedUrl = normalizeUrl(item.url);
  if (await NewsItemModel.exists({ normalizedUrl })) return 'exists';
  if (item.guid && (await NewsItemModel.exists({ source: source._id, guid: item.guid }))) return 'exists';

  const normalizedTitle = normalizeTitle(item.title);
  const since = new Date(Date.now() - settings.duplicateWindowHours * 3600_000);
  const candidates = await NewsItemModel.find({ createdAt: { $gte: since }, status: { $ne: 'ignored' } })
    .select('normalizedTitle cluster source')
    .sort({ createdAt: -1 })
    .limit(3000)
    .lean();
  let best: { id: unknown; cluster: unknown; score: number } | null = null;
  for (const c of candidates) {
    const score = titleSimilarity(normalizedTitle, c.normalizedTitle || '');
    if (!best || score > best.score) best = { id: c._id, cluster: c.cluster || c._id, score };
  }
  const isDuplicate = Boolean(best && best.score >= settings.relatedThreshold);

  const text = `${item.title} ${item.description}`;
  const classification = classifyStory(text, { topics: (source as any).topics, scope: (source as any).scope, region: (source as any).region }, await activeCategories());
  const doc = new NewsItemModel({
    source: source._id,
    sourceName: source.attributionName || source.name,
    rightsMode: source.rightsMode,
    trustLevel: source.trustLevel,
    priority: source.priority,
    language: source.language,
    guid: item.guid.slice(0, 2048),
    url: item.url.slice(0, 2048),
    normalizedUrl,
    title: item.title,
    normalizedTitle,
    description: item.description,
    // The publisher's image is kept only when its images may be reused (public domain / government material).
    imageUrl: (source as any).imagesReusable && item.imageUrl ? item.imageUrl.slice(0, 2048) : '',
    sourcePublishedAt: item.publishedAt,
    categoryHint: item.category,
    sensitivity: detectSensitivity(text),
    topics: classification.topics,
    locations: classification.locations,
    ...(classification.suggestedCategory ? { suggestedCategory: classification.suggestedCategory } : {}),
    status: isDuplicate ? 'duplicate' : 'new',
    isClusterLeader: !isDuplicate,
    ...(isDuplicate ? { duplicateOf: best!.id, cluster: best!.cluster, similarity: best!.score } : {}),
  });
  if (!isDuplicate) doc.cluster = doc._id;
  try {
    await doc.save();
  } catch (err: any) {
    if (err?.code === 11000) return 'exists'; // a concurrent run stored it first
    throw err;
  }
  if (isDuplicate) await enrichCluster(best!.cluster, doc);
  return isDuplicate ? 'duplicate' : 'new';
}

/**
 * Story grouping: the cluster leader collects the beats, places and sensitivity of every outlet that
 * carried the story, and is flagged "breaking" when several distinct sources report it within a short window.
 */
async function enrichCluster(clusterId: unknown, member: { topics?: string[]; locations?: string[]; sensitivity?: string[] }) {
  try {
    await NewsItemModel.updateOne(
      { _id: clusterId },
      { $addToSet: { topics: { $each: member.topics || [] }, locations: { $each: member.locations || [] }, sensitivity: { $each: member.sensitivity || [] } } },
    );
    const recentSources = await NewsItemModel.distinct('source', { cluster: clusterId as any, createdAt: { $gte: new Date(Date.now() - BREAKING_WINDOW_MS) } });
    if (recentSources.length >= BREAKING_SOURCES) await NewsItemModel.updateOne({ _id: clusterId }, { $addToSet: { topics: 'breaking' } });
  } catch (err) {
    logger.warn(`News automation: updating story group ${String(clusterId)} failed: ${(err as Error).message}`);
  }
}

function backoffMs(intervalMs: number, failures: number, retryAfterSeconds?: number) {
  if (retryAfterSeconds && retryAfterSeconds > 0) return Math.min(MAX_BACKOFF_MS, Math.max(intervalMs, retryAfterSeconds * 1000));
  return Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** Math.min(failures, 6));
}

/**
 * Fetches one source. The source document is claimed atomically, so two workers (or a cron call
 * overlapping the timer) never fetch the same source at the same time.
 */
export async function fetchSource(sourceId: string, trigger: 'schedule' | 'manual' | 'cron'): Promise<FetchOutcome> {
  const settings = await getAutomationSettings();
  const now = new Date();
  const source = await NewsSourceModel.findOneAndUpdate(
    { _id: sourceId, $or: [{ lockedAt: { $exists: false } }, { lockedAt: null }, { lockedAt: { $lte: new Date(now.getTime() - SOURCE_LOCK_MS) } }] },
    { $set: { lockedBy: WORKER_ID, lockedAt: now } },
    { new: true },
  );
  if (!source) return { status: 'skipped', itemsFound: 0, itemsNew: 0, itemsDuplicate: 0, error: 'Another worker is fetching this source' };

  const intervalMs = settings.fetchIntervalMinutes * 60_000;
  const started = Date.now();
  const outcome: FetchOutcome = { status: 'success', itemsFound: 0, itemsNew: 0, itemsDuplicate: 0 };
  const update: Record<string, unknown> = { lastFetchAt: now };
  try {
    await assertRobotsAllowed(source.feedUrl);
    const { url, headers } = buildRequest(source);
    const res = await safeFetch(url, { headers });
    outcome.httpStatus = res.status;
    if (res.status === 304) {
      outcome.status = 'not_modified';
    } else if (res.status < 200 || res.status >= 300) {
      throw httpFailure(res, new URL(url).hostname);
    } else {
      const items = parseBody(source, res.body)
        .sort((a, b) => (b.publishedAt?.getTime() || 0) - (a.publishedAt?.getTime() || 0))
        .slice(0, settings.maxItemsPerRun);
      outcome.itemsFound = items.length;
      for (const item of items) {
        const r = await ingestItem(source, item, settings);
        if (r === 'new') outcome.itemsNew += 1;
        else if (r === 'duplicate') outcome.itemsDuplicate += 1;
      }
      update.etag = String(res.headers.etag || '').slice(0, 300);
      update.lastModified = String(res.headers['last-modified'] || '').slice(0, 100);
    }
    Object.assign(update, { lastSuccessAt: now, lastError: '', lastErrorCode: '', consecutiveFailures: 0, lastHttpStatus: outcome.httpStatus, nextFetchAt: new Date(Date.now() + intervalMs), autoPausedAt: null, autoPausedReason: '' });
    if ((source as any).autoPausedAt) logger.info(`News fetch: "${source.name}" works again; auto-pause lifted.`);
  } catch (err) {
    const fe = err instanceof FetchError ? err : err instanceof FeedParseError ? new FetchError(err.message, err.code) : null;
    const message = fe ? fe.message : 'Unexpected error while fetching (see server log)';
    if (!fe) logger.error(`News fetch: unexpected error for source ${source._id}`, err);
    outcome.status = 'error';
    outcome.error = message;
    outcome.errorCode = fe?.code || 'UNEXPECTED';
    outcome.httpStatus = fe?.status ?? outcome.httpStatus;
    const failures = (source.consecutiveFailures || 0) + 1;
    // Permanent refusals (403/404…) wait a day instead of hammering the publisher every cycle.
    const wait = fe?.permanent ? MAX_BACKOFF_MS : backoffMs(intervalMs, failures, fe?.retryAfterSeconds);
    const wasPaused = Boolean((source as any).autoPausedAt);
    const autoPause = failures >= AUTO_PAUSE_AFTER_FAILURES;
    Object.assign(update, {
      lastError: message,
      lastErrorCode: outcome.errorCode,
      lastHttpStatus: outcome.httpStatus,
      consecutiveFailures: failures,
      nextFetchAt: new Date(Date.now() + (autoPause ? Math.max(wait, AUTO_PAUSE_PROBE_MS) : wait)),
      ...(autoPause ? { autoPausedAt: (source as any).autoPausedAt || now, autoPausedReason: `${failures} fetches in a row failed (${outcome.errorCode}): ${message}`.slice(0, 500) } : {}),
    });
    // Safe diagnostics only: source name, host, status and code (never the full URL: keys may be in the query).
    let host = '';
    try {
      host = new URL(source.feedUrl).hostname;
    } catch {
      /* invalid URLs are refused on save */
    }
    logger.warn(`News fetch failed for "${source.name}" [${host}] code=${outcome.errorCode} status=${outcome.httpStatus ?? '-'} (${failures} in a row${fe?.permanent ? ', permanent: next try in 24 h' : ''}): ${message}`);
    if (autoPause && !wasPaused) {
      // One alert when the source is paused; no daily repeats while it stays paused.
      void raiseAlert(`source-paused:${source._id}`, `News source auto-paused: ${source.name}`, `${failures} fetches in a row have failed (last error: ${message}). It is now tried only every ${AUTO_PAUSE_PROBE_MS / 3600_000} h and resumes by itself when it works again.`);
    } else if (!wasPaused && failures >= (settings.sourceFailureAlertThreshold || 3)) {
      void raiseAlert(`source:${source._id}`, `News source failing: ${source.name}`, `${failures} fetches in a row have failed. Last error: ${message}`);
    }
  }

  await NewsSourceModel.updateOne(
    { _id: source._id, lockedBy: WORKER_ID },
    { $set: update, $inc: { totalItems: outcome.itemsNew + outcome.itemsDuplicate }, $unset: { lockedBy: '', lockedAt: '' } },
  );
  await SourceFetchLogModel.create({
    source: source._id,
    trigger,
    status: outcome.status,
    httpStatus: outcome.httpStatus,
    itemsFound: outcome.itemsFound,
    itemsNew: outcome.itemsNew,
    itemsDuplicate: outcome.itemsDuplicate,
    error: outcome.error || '',
    errorCode: outcome.errorCode || '',
    durationMs: Date.now() - started,
  }).catch(() => undefined);
  return outcome;
}
