import { env } from '../../config/env';
import { isDatabaseReady } from '../../config/db';
import { AutomationCounterModel, AutomationLockModel, AutomationRunLogModel, NewsItemModel, NewsSourceModel } from '../../models';
import { logger } from '../../utils/logger';
import { fetchSource, WORKER_ID } from './fetcher';
import { claimNextQueued, processClaimedItem } from './generator';
import { purgeStaleItems } from './queries';
import { raiseAlert } from './alerts';
import { getAutomationSettings, istDay } from './settings';
import { autoSyncCatalogIfNeeded, verifyCatalogSources } from './sourceCatalog';
import { AUTO_DRAFT_MAX_AGE_HOURS, queueRank, sortByQueuePriority, tooOldForAutoDraft } from './hardBlocks';

/**
 * News automation worker.
 *
 * - Runs inside the API process (like the publishing scheduler) but never blocks requests:
 *   all work is async network I/O, started from a timer, with small batches.
 * - A MongoDB lease lock ("news-worker") makes sure only ONE instance runs a cycle at a time,
 *   even with several Render instances or an external cron call overlapping the timer.
 *   Individual sources and stories are additionally claimed atomically.
 * - The timer only *checks* every minute; each source's next fetch time lives in the database
 *   (nextFetchAt), so the admin-configured interval survives restarts and deploys.
 * - On Render's free plan the service sleeps when idle and timers stop: configure the external
 *   trigger POST /api/news-automation/cron/tick (see the report) to keep fetching on schedule.
 */

const TICK_MS = env.NEWS_AUTOMATION_TICK_MS;
const LEASE_MS = 10 * 60_000;
const SOURCES_PER_CYCLE = 25;
const FETCH_CONCURRENCY = 3;
const GENERATIONS_PER_CYCLE_HARD_CAP = 10;

let timer: NodeJS.Timeout | null = null;
let inProcess = false;
let manualRerun = false;
let runningTrigger: Trigger | null = null;
let lastLocalTickAt: Date | null = null;

export type Trigger = 'schedule' | 'manual' | 'cron';

/** True the first time it is called on an IST day for `key` (cluster-safe, via a unique counter). */
async function onceToday(key: string): Promise<boolean> {
  try {
    await AutomationCounterModel.create({ key: `${key}:${istDay()}`, count: 1 });
    return true;
  } catch (err: any) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

async function acquireLease(): Promise<boolean> {
  const now = new Date();
  try {
    const doc = await AutomationLockModel.findOneAndUpdate(
      { key: 'news-worker', $or: [{ lockedUntil: { $lte: now } }, { lockedBy: WORKER_ID }] },
      { $set: { lockedBy: WORKER_ID, lockedUntil: new Date(now.getTime() + LEASE_MS) } },
      { upsert: true, new: true },
    );
    return doc?.lockedBy === WORKER_ID;
  } catch (err: any) {
    if (err?.code === 11000) return false; // held by another instance
    throw err;
  }
}

async function releaseLease(summary: Record<string, unknown>, trigger: Trigger, error = '') {
  await AutomationLockModel.updateOne(
    { key: 'news-worker', lockedBy: WORKER_ID },
    { $set: { lockedBy: '', lockedUntil: new Date(0), lastRunAt: new Date(), lastRunTrigger: trigger, lastRunSummary: summary, lastRunError: error } },
  );
}

/** Extends the lease while a long cycle (several AI calls) is still working. */
async function renewLease() {
  await AutomationLockModel.updateOne({ key: 'news-worker', lockedBy: WORKER_ID }, { $set: { lockedUntil: new Date(Date.now() + LEASE_MS) } }).catch(() => undefined);
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const item = items[i++];
        await fn(item);
      }
    }),
  );
}

/** Drains the generation queue (bounded). Separate from fetching so manual "Generate" works with auto-fetch off. */
export async function processQueue(maxItems = GENERATIONS_PER_CYCLE_HARD_CAP, onEach?: () => Promise<void>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (let n = 0; n < maxItems; n += 1) {
    const item = await claimNextQueued();
    if (!item) break;
    const { outcome, autoPublish } = await processClaimedItem(item);
    counts[outcome] = (counts[outcome] || 0) + 1;
    if (autoPublish) counts[`auto_${autoPublish}`] = (counts[`auto_${autoPublish}`] || 0) + 1;
    if (onEach) await onEach();
  }
  return counts;
}

async function writeRunLog(trigger: Trigger, startedAt: Date, summary: Record<string, any>, error = '') {
  const fetch = typeof summary.fetch === 'object' ? summary.fetch : null;
  const gen = (summary.generation || {}) as Record<string, number>;
  const drafts = (gen.generated || 0) + (gen.needs_research || 0);
  const failures = gen.failed || 0;
  const busy = Boolean(fetch?.sources || summary.autoQueued || Object.keys(gen).length || error || (summary.paused && trigger !== 'schedule'));
  // Quiet scheduled ticks (nothing due) are not logged, so the log shows real work only.
  if (!busy && trigger === 'schedule') return;
  await AutomationRunLogModel.create({
    trigger,
    workerId: WORKER_ID,
    status: error ? 'error' : summary.paused ? 'skipped' : fetch?.errors || failures ? 'partial' : 'success',
    startedAt,
    durationMs: Date.now() - startedAt.getTime(),
    sourcesFetched: fetch?.sources || 0,
    sourceErrors: fetch?.errors || 0,
    itemsNew: fetch?.newItems || 0,
    itemsDuplicate: fetch?.duplicates || 0,
    autoQueued: summary.autoQueued || 0,
    drafts,
    failures,
    autoPublished: gen.auto_published || 0,
    readyForApproval: (gen.auto_ready || 0) + (gen.auto_off || 0),
    heldForReview: gen.auto_held || 0,
    qualityRejected: gen.auto_quality_rejected || 0,
    note: summary.paused ? 'Automation is paused' : typeof summary.fetch === 'string' ? summary.fetch : '',
    error,
  }).catch((err) => logger.warn(`News automation: writing the run log failed: ${(err as Error).message}`));
}

/** One full cycle: fetch due sources, auto-queue eligible stories (if enabled), drain the queue. */
export async function runCycle(trigger: Trigger): Promise<Record<string, unknown>> {
  if (!isDatabaseReady()) return { skipped: 'database not ready' };
  if (inProcess) {
    // An admin's "Run now" during a scheduled cycle is not dropped: it runs right after the current cycle.
    if (trigger === 'manual' && runningTrigger !== 'manual') manualRerun = true;
    return { skipped: 'a cycle is already running in this instance' };
  }
  inProcess = true;
  runningTrigger = trigger;
  lastLocalTickAt = new Date();
  try {
    if (!(await acquireLease())) return { skipped: 'another instance holds the worker lock' };
    const summary: Record<string, unknown> = {};
    const startedAt = new Date();
    try {
      const settings = await getAutomationSettings();
      // Paused: scheduled/cron cycles do nothing automatic. Manual "Fetch now" still works.
      if (settings.paused && trigger !== 'manual') {
        summary.paused = true;
        await releaseLease(summary, trigger);
        await writeRunLog(trigger, startedAt, summary);
        return summary;
      }
      // 0. Official source catalog: add newly verified sources once per catalog version, and re-verify
      //    auto-managed catalog sources once a day (never touches sources an admin manages).
      try {
        const synced = await autoSyncCatalogIfNeeded(settings as any);
        if (synced) summary.catalog = { created: synced.filter((r) => r.action === 'created').length, enabled: synced.filter((r) => r.action === 'created' && r.enabled).length };
        if (env.SOURCE_CATALOG_AUTO_SYNC && (await onceToday('catalog-verify'))) summary.catalogVerify = await verifyCatalogSources();
      } catch (err) {
        logger.warn(`Source catalog maintenance failed: ${(err as Error).message}`);
      }
      await renewLease();
      // 1. Fetch
      if (settings.autoFetchEnabled || trigger === 'manual') {
        const now = new Date();
        const due = await NewsSourceModel.find({ enabled: true, $or: [{ nextFetchAt: { $exists: false } }, { nextFetchAt: null }, { nextFetchAt: { $lte: now } }] })
          .sort({ priority: -1, nextFetchAt: 1 })
          .limit(SOURCES_PER_CYCLE)
          .select('_id')
          .lean();
        const fetched = { sources: due.length, newItems: 0, duplicates: 0, errors: 0 };
        await mapLimit(due, FETCH_CONCURRENCY, async (s) => {
          const r = await fetchSource(String(s._id), trigger);
          fetched.newItems += r.itemsNew;
          fetched.duplicates += r.itemsDuplicate;
          if (r.status === 'error') fetched.errors += 1;
        });
        summary.fetch = fetched;
        await renewLease();
      } else {
        summary.fetch = 'auto-fetch is off';
      }
      // 2. Auto-draft (optional). Generation makes drafts; autoPublish.ts alone decides whether an ordinary
      //    story may go live. Category-based: limited to the
      //    configured beats; breaking stories and higher-priority sources go first.
      // Free AI allowance used up: no drafting until the reset (stories are kept and drafted later).
      const quotaPaused = Boolean(settings.aiQuotaPausedUntil && new Date(settings.aiQuotaPausedUntil) > new Date());
      if (quotaPaused) summary.aiQuotaPausedUntil = settings.aiQuotaPausedUntil;
      if (!quotaPaused && settings.aiGenerationEnabled && settings.autoGenerateDrafts && settings.maxAutoGenerationsPerRun > 0) {
        // Only recent stories (72 h); priority: breaking > trending (2+ sources) > local > rest, newest first.
        const cutoff = new Date(Date.now() - AUTO_DRAFT_MAX_AGE_HOURS * 3600_000);
        const filter: Record<string, unknown> = {
          status: 'new',
          isClusterLeader: true,
          rightsMode: { $in: ['licensed', 'official_public'] },
          $or: [{ sourcePublishedAt: { $gte: cutoff } }, { sourcePublishedAt: null, createdAt: { $gte: cutoff } }],
        };
        const topics = (settings.autoGenerateTopics || []) as string[];
        if (topics.length) filter.topics = { $in: topics };
        const pool = await NewsItemModel.find(filter)
          .sort({ createdAt: -1 })
          .limit(Math.max(50, settings.maxAutoGenerationsPerRun * 20))
          .select('_id cluster topics locations sourcePublishedAt createdAt')
          .lean();
        const clusterIds = pool.map((p) => p.cluster || p._id);
        const sourceCounts = await NewsItemModel.aggregate([
          { $match: { cluster: { $in: clusterIds } } },
          { $group: { _id: '$cluster', sources: { $addToSet: '$source' } } },
        ]);
        const distinct = new Map(sourceCounts.map((c) => [String(c._id), (c.sources || []).length]));
        const candidates = sortByQueuePriority(
          pool
            .filter((p) => !tooOldForAutoDraft(p.sourcePublishedAt, p.createdAt))
            .map((p) => ({ ...p, rank: queueRank({ topics: p.topics as string[], locations: p.locations as string[], distinctSources: distinct.get(String(p.cluster || p._id)) || 1 }), publishedAt: p.sourcePublishedAt })),
        ).slice(0, settings.maxAutoGenerationsPerRun);
        let queued = 0;
        for (const c of candidates) {
          const r = await NewsItemModel.updateOne({ _id: c._id, status: 'new' }, { $set: { status: 'queued', lastError: '', attempts: 0, queueRank: c.rank } });
          queued += r.modifiedCount;
        }
        summary.autoQueued = queued;
      }
      // 3. Generate queued drafts (lease renewed after each AI call)
      if (settings.aiGenerationEnabled && !quotaPaused) summary.generation = await processQueue(Math.min(GENERATIONS_PER_CYCLE_HARD_CAP, Math.max(1, settings.maxAutoGenerationsPerRun + 3)), renewLease);
      // 4. Housekeeping: untouched stories without a draft expire after 30 days.
      const purged = await purgeStaleItems();
      if (purged) summary.purged = purged;
      await releaseLease(summary, trigger);
      await writeRunLog(trigger, startedAt, summary);
      return summary;
    } catch (err) {
      logger.error('News automation cycle failed', err);
      const message = err instanceof Error ? err.message.slice(0, 300) : 'error';
      await releaseLease(summary, trigger, message).catch(() => undefined);
      await writeRunLog(trigger, startedAt, summary, message);
      void raiseAlert('cycle-error', 'News automation cycle failed', message);
      return { ...summary, error: 'cycle failed (see server log)' };
    }
  } finally {
    inProcess = false;
    runningTrigger = null;
    if (manualRerun) {
      manualRerun = false;
      setImmediate(() => triggerCycle('manual'));
    }
  }
}

let queueDraining = false;
let queueAgain = false;
/**
 * Drains the generation queue in the background (used by "Generate"/"Regenerate"/"Retry").
 * Does not fetch feeds. Items are claimed atomically, so this is safe next to a running cycle.
 */
export function triggerQueueSoon() {
  if (queueDraining) {
    queueAgain = true;
    return;
  }
  queueDraining = true;
  setImmediate(async () => {
    try {
      do {
        queueAgain = false;
        if (!isDatabaseReady()) break;
        const settings = await getAutomationSettings();
        if (!settings.aiGenerationEnabled) break;
        await processQueue();
      } while (queueAgain);
    } catch (err) {
      logger.error('News automation queue drain failed', err);
    } finally {
      queueDraining = false;
    }
  });
}

/** Starts a full cycle in the background (admin "Run now" and the cron endpoint). */
export function triggerCycle(trigger: Trigger) {
  void runCycle(trigger).catch((err) => logger.error('News automation background cycle failed', err));
}

export function startNewsWorker() {
  if (!env.NEWS_AUTOMATION_WORKER_ENABLED) {
    logger.warn('News automation worker disabled (NEWS_AUTOMATION_WORKER_ENABLED=false)');
    return;
  }
  if (timer) return;
  logger.info(`News automation worker started (worker ${WORKER_ID}, checks every ${TICK_MS / 1000}s; fetch interval set in the admin)`);
  timer = setInterval(() => triggerCycle('schedule'), TICK_MS);
  timer.unref();
  setTimeout(() => triggerCycle('schedule'), Math.min(15_000, TICK_MS)).unref();
}

export function stopNewsWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

export async function getWorkerStatus() {
  const lock = await AutomationLockModel.findOne({ key: 'news-worker' }).lean();
  return {
    enabledInThisInstance: env.NEWS_AUTOMATION_WORKER_ENABLED,
    timerRunning: Boolean(timer),
    workerId: WORKER_ID,
    lastLocalTickAt,
    lastRunAt: lock?.lastRunAt || null,
    lastRunTrigger: lock?.lastRunTrigger || '',
    lastRunSummary: lock?.lastRunSummary || null,
    lastRunError: lock?.lastRunError || '',
    lockHeld: Boolean(lock && lock.lockedUntil && new Date(lock.lockedUntil) > new Date()),
    cronConfigured: Boolean(env.newsCronSecret),
  };
}
