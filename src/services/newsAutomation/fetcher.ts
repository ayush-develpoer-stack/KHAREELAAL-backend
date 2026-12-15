import os from 'node:os';
import { NewsItemModel, NewsSourceModel, SourceFetchLogModel, type NewsSourceDocument } from '../../models';
import { logger } from '../../utils/logger';
import { normalizeTitle, normalizeUrl, titleSimilarity } from './dedupe';
import { FeedParseError, parseFeedXml, parseJsonApi, type ParsedFeedItem } from './feedParser';
import { assertRobotsAllowed, FetchError, safeFetch } from './safeFetch';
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

/** Only env vars with this prefix may be referenced by a source (an admin can never point a feed at JWT_SECRET). */
export const API_KEY_ENV_PATTERN = /^NEWS_API_KEY_[A-Z0-9_]{1,60}$/;

export interface FetchOutcome {
  status: 'success' | 'not_modified' | 'error' | 'skipped';
  itemsFound: number;
  itemsNew: number;
  itemsDuplicate: number;
  error?: string;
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

/** Parses a fetched body for a source (also used by the "Test source" preview). */
export function parseBody(source: Pick<NewsSourceDocument, 'type' | 'apiConfig'>, body: string): ParsedFeedItem[] {
  const parsed = source.type === 'json_api' ? parseJsonApi(body, source.apiConfig || {}) : parseFeedXml(body);
  return parsed.items.filter((it) => it.title && /^https?:\/\//i.test(it.url));
}

/** Fetch + parse without storing anything (admin "Test" button). */
export async function previewSource(source: Pick<NewsSourceDocument, 'type' | 'apiConfig' | 'feedUrl' | 'etag' | 'lastModified'>) {
  await assertRobotsAllowed(source.feedUrl);
  const { url, headers } = buildRequest({ ...source, etag: '', lastModified: '' } as NewsSourceDocument);
  const res = await safeFetch(url, { headers });
  if (res.status < 200 || res.status >= 300) throw new FetchError(`The source answered HTTP ${res.status}`, 'HTTP_ERROR', res.status);
  const items = parseBody(source, res.body);
  return { httpStatus: res.status, itemsFound: items.length, sample: items.slice(0, 5) };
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

function parseRetryAfter(value: unknown): number | undefined {
  const s = String(value || '').trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  const d = Date.parse(s);
  return Number.isNaN(d) ? undefined : Math.max(0, Math.round((d - Date.now()) / 1000));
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
  let retryAfter: number | undefined;
  const update: Record<string, unknown> = { lastFetchAt: now };
  try {
    await assertRobotsAllowed(source.feedUrl);
    const { url, headers } = buildRequest(source);
    const res = await safeFetch(url, { headers });
    outcome.httpStatus = res.status;
    if (res.status === 304) {
      outcome.status = 'not_modified';
    } else if (res.status === 429 || res.status === 503) {
      retryAfter = parseRetryAfter(res.headers['retry-after']);
      throw new FetchError(`Rate limited by the source (HTTP ${res.status})`, 'RATE_LIMITED', res.status, retryAfter);
    } else if (res.status < 200 || res.status >= 300) {
      throw new FetchError(`The source answered HTTP ${res.status}`, 'HTTP_ERROR', res.status);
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
    Object.assign(update, { lastSuccessAt: now, lastError: '', consecutiveFailures: 0, lastHttpStatus: outcome.httpStatus, nextFetchAt: new Date(Date.now() + intervalMs) });
  } catch (err) {
    const fe = err instanceof FetchError ? err : err instanceof FeedParseError ? new FetchError(err.message, 'PARSE_ERROR') : null;
    const message = fe ? fe.message : 'Unexpected error while fetching (see server log)';
    if (!fe) logger.error(`News fetch: unexpected error for source ${source._id}`, err);
    outcome.status = 'error';
    outcome.error = message;
    outcome.httpStatus = fe?.status ?? outcome.httpStatus;
    const failures = (source.consecutiveFailures || 0) + 1;
    Object.assign(update, {
      lastError: message,
      lastHttpStatus: outcome.httpStatus,
      consecutiveFailures: failures,
      nextFetchAt: new Date(Date.now() + backoffMs(intervalMs, failures, fe?.retryAfterSeconds ?? retryAfter)),
    });
    logger.warn(`News fetch failed for "${source.name}" (${failures} in a row): ${message}`);
    if (failures >= (settings.sourceFailureAlertThreshold || 3)) {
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
    durationMs: Date.now() - started,
  }).catch(() => undefined);
  return outcome;
}
