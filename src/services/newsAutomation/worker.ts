import { env } from '../../config/env';
import { isDatabaseReady } from '../../config/db';
import { ArticleModel, AutomationCounterModel, AutomationLockModel, AutomationRunLogModel, GENERATION_RIGHTS, NewsItemModel, NewsSourceModel } from '../../models';
import { logger } from '../../utils/logger';
import { fetchSource, WORKER_ID } from './fetcher';
import { claimNextQueued, processClaimedItem } from './generator';
import { purgeStaleItems } from './queries';
import { raiseAlert } from './alerts';
import { getAutomationSettings, istDay, istDayStart, type AutomationSettingsDoc } from './settings';
import { planDrafting, publishStale, type PacingPlan } from './pacing';
import { autoSyncCatalogIfNeeded, verifyCatalogSources } from './sourceCatalog';
import { AUTO_DRAFT_MAX_AGE_HOURS, precheckSourceRisk, queueRank, sortByQueuePriority, tooOldForAutoDraft } from './hardBlocks';
import { resolveNeedsResearch } from './needsResearch';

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
/** The dashboard and the external monitor warn when no cycle ran for this long. */
const CYCLE_STALE_MS = 60 * 60_000;
/** Expected cadence of the external cron (cron-job.org) when the in-process timer is not running. */
const EXTERNAL_CRON_MS = 30 * 60_000;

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
export async function processQueue(
  maxItems = GENERATIONS_PER_CYCLE_HARD_CAP,
  onEach?: () => Promise<void>,
  /** Stops before the next story when it returns true (pacing: the cycle's AI calls are used up). */
  shouldStop?: () => Promise<boolean>,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (let n = 0; n < maxItems; n += 1) {
    if (shouldStop && (await shouldStop())) break;
    const item = await claimNextQueued();
    if (!item) break;
    const { outcome, autoPublish } = await processClaimedItem(item);
    counts[outcome] = (counts[outcome] || 0) + 1;
    if (autoPublish) counts[`auto_${autoPublish}`] = (counts[`auto_${autoPublish}`] || 0) + 1;
    if (onEach) await onEach();
  }
  return counts;
}

/** AI calls counted against today's limit (every draft attempt, fallback and image-relevance call). */
export async function aiCallsToday(): Promise<number> {
  const c = await AutomationCounterModel.findOne({ key: `gen:${istDay()}` }).select('count').lean();
  return c?.count || 0;
}

export async function lastAutoPublished() {
  return ArticleModel.findOne({ status: 'published', 'ai.autoPublish.decision': 'published' })
    .sort({ 'ai.autoPublish.publishedAt': -1, publishedAt: -1 })
    .select('title slug publishedAt ai.autoPublish.publishedAt')
    .lean();
}

/** How many automatic drafts the current cycle may make (see pacing.ts). */
export async function currentPacing(settings: AutomationSettingsDoc, now = new Date(), opts: { manual?: boolean } = {}) {
  const [usedToday, last] = await Promise.all([aiCallsToday(), lastAutoPublished()]);
  const lastAt = (last as any)?.ai?.autoPublish?.publishedAt || last?.publishedAt || null;
  const lastAutoPublishAt = lastAt ? new Date(lastAt) : null;
  const plan: PacingPlan = planDrafting({
    now,
    dayStart: istDayStart(now),
    maxAiCallsPerCycle: settings.maxAiCallsPerCycle ?? 1,
    // An admin's "Fetch now" is not held back by the gap / spread (the daily limit and per-cycle cap still apply).
    minMinutesBetweenPublishes: opts.manual ? 0 : (settings.minMinutesBetweenPublishes ?? 20),
    spreadAcrossDay: opts.manual ? false : (settings.spreadAiCallsAcrossDay ?? true),
    maxPerDay: settings.maxGenerationsPerDay,
    usedToday,
    lastAutoPublishAt,
  });
  return { plan, usedToday, lastAutoPublishAt, lastAutoPublishedTitle: last?.title || '', lastAutoPublishedSlug: (last as any)?.slug || '' };
}

/**
 * Status for the external monitor and the dashboard: is the automation alive and publishing?
 * Never contains secrets.
 */
export async function automationHealth(now = new Date()) {
  const settings = await getAutomationSettings();
  const [pacing, lock, queued] = await Promise.all([
    currentPacing(settings, now),
    AutomationLockModel.findOne({ key: 'news-worker' }).select('lastRunAt lastRunTrigger lastCronAt').lean(),
    NewsItemModel.countDocuments({ status: 'queued' }),
  ]);
  const quotaPaused = Boolean(settings.aiQuotaPausedUntil && new Date(settings.aiQuotaPausedUntil) > now);
  const limitReached = quotaPaused || pacing.usedToday >= settings.maxGenerationsPerDay;
  const lastRunAt = lock?.lastRunAt ? new Date(lock.lastRunAt) : null;
  const active = !settings.paused && settings.aiGenerationEnabled && settings.autoGenerateDrafts && settings.autoPublishEnabled && !settings.autoPublishManualApproval;
  return {
    lastCycleAt: lastRunAt,
    lastCycleTrigger: lock?.lastRunTrigger || '',
    lastCronAt: lock?.lastCronAt || null,
    cycleStale: !lastRunAt || now.getTime() - lastRunAt.getTime() > CYCLE_STALE_MS,
    nextExpectedCycleAt: lastRunAt ? new Date(Math.max(now.getTime(), lastRunAt.getTime() + (timer ? TICK_MS : EXTERNAL_CRON_MS))) : null,
    lastAutoPublishAt: pacing.lastAutoPublishAt,
    lastAutoPublishedTitle: pacing.lastAutoPublishedTitle,
    aiCallsToday: pacing.usedToday,
    maxAiCallsPerDay: settings.maxGenerationsPerDay,
    limitReached,
    quotaPausedUntil: quotaPaused ? settings.aiQuotaPausedUntil : null,
    queueSize: queued,
    pacing: {
      reason: pacing.plan.reason,
      slotsNow: pacing.plan.slots,
      nextDraftAt: pacing.plan.nextDraftAt,
      maxAiCallsPerCycle: settings.maxAiCallsPerCycle ?? 1,
      minMinutesBetweenPublishes: settings.minMinutesBetweenPublishes ?? 20,
      spreadAcrossDay: settings.spreadAiCallsAcrossDay ?? true,
    },
    active,
    publishStale: publishStale({ now, dayStart: istDayStart(now), lastAutoPublishAt: pacing.lastAutoPublishAt, limitReached, active }),
  };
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
    aiCalls: Number(summary.aiCalls) || 0,
    pacing: (summary.pacing as any)?.reason || '',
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
      // Pacing: how many AI drafting calls this cycle may make (spreads the daily allowance over the day).
      const pacing = await currentPacing(settings, new Date(), { manual: trigger === 'manual' });
      const slots = quotaPaused ? 0 : pacing.plan.slots;
      summary.pacing = { reason: quotaPaused ? 'quota_paused' : pacing.plan.reason, slots, used: pacing.usedToday, nextDraftAt: pacing.plan.nextDraftAt };
      // Stories queued automatically but now older than 72 h are not drafted any more (editor requests are kept).
      const freshCutoff = new Date(Date.now() - AUTO_DRAFT_MAX_AGE_HOURS * 3600_000);
      await NewsItemModel.updateMany(
        { status: 'queued', requestedBy: null, $or: [{ sourcePublishedAt: { $lt: freshCutoff } }, { sourcePublishedAt: null, createdAt: { $lt: freshCutoff } }] },
        { $set: { status: 'new', nextAttemptAt: null, lastError: `Older than ${AUTO_DRAFT_MAX_AGE_HOURS} h: no longer drafted automatically.` } },
      );
      if (slots > 0 && settings.aiGenerationEnabled && settings.autoGenerateDrafts) {
        // Only recent stories (72 h); priority: breaking > trending (2+ sources) > local > rest, newest first.
        const cutoff = new Date(Date.now() - AUTO_DRAFT_MAX_AGE_HOURS * 3600_000);
        const filter: Record<string, unknown> = {
          status: 'new',
          isClusterLeader: true,
          rightsMode: { $in: ['licensed', 'official_public'] },
          'autoSkip.at': { $exists: false },
          $or: [{ sourcePublishedAt: { $gte: cutoff } }, { sourcePublishedAt: null, createdAt: { $gte: cutoff } }],
        };
        const topics = (settings.autoGenerateTopics || []) as string[];
        if (topics.length) filter.topics = { $in: topics };
        const pool = await NewsItemModel.find(filter)
          .sort({ createdAt: -1 })
          .limit(100)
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
        );
        // Queue only what this cycle can draft: the order is re-decided every cycle, so the freshest
        // breaking story always goes first instead of waiting behind an old backlog.
        const waiting = await NewsItemModel.countDocuments({ status: 'queued', $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: new Date() } }] });
        const wanted = Math.max(0, slots - waiting);
        let queued = 0;
        let skipped = 0;
        // Pre-check (no AI call): a story whose source text already hits a hard-block is not drafted
        // automatically, so the daily AI calls go to stories that can be published.
        for (const c of candidates) {
          if (queued >= wanted || skipped >= 50) break;
          const members = await NewsItemModel.find({ cluster: c.cluster || c._id, rightsMode: { $in: GENERATION_RIGHTS } }).select('title description trustLevel rightsMode').lean();
          const risk = precheckSourceRisk(members.map((m) => ({ title: m.title, description: m.description || '', trustLevel: m.trustLevel, rightsMode: m.rightsMode })));
          if (risk.length) {
            await NewsItemModel.updateOne(
              { _id: c._id, status: 'new' },
              { $set: { autoSkip: { at: new Date(), reasons: risk }, lastError: `Not drafted automatically (saves an AI call): likely hard-block — ${risk.join('; ')}. An editor can still generate it.`.slice(0, 1000) } },
            );
            skipped += 1;
            continue;
          }
          const r = await NewsItemModel.updateOne({ _id: c._id, status: 'new' }, { $set: { status: 'queued', lastError: '', attempts: 0, queueRank: c.rank } });
          queued += r.modifiedCount;
        }
        summary.autoQueued = queued;
        if (skipped) summary.precheckSkipped = skipped;
      }
      // 3. Generate queued drafts (lease renewed after each AI call)
      // A held or rejected draft does not use up the cycle: the loop goes on with the next story while
      // the cycle still has AI calls left (one story can use 2 calls when the fallback model answers).
      if (settings.aiGenerationEnabled && slots > 0) {
        const startUsed = pacing.usedToday;
        summary.generation = await processQueue(Math.min(GENERATIONS_PER_CYCLE_HARD_CAP, slots), renewLease, async () => (await aiCallsToday()) - startUsed >= slots);
        summary.aiCalls = Math.max(0, (await aiCallsToday()) - startUsed);
      }
      // 4. Housekeeping: untouched stories without a draft expire after 30 days; "needs research" stories are
      //    re-queued when a second rights-cleared source joins, or dropped after 24 h.
      const purged = await purgeStaleItems();
      if (purged) summary.purged = purged;
      const research = await resolveNeedsResearch();
      if (research.requeued || research.dropped) summary.needsResearch = research;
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

/** True while this instance is running a cycle (the cron endpoint reports it; the call is then a no-op). */
export function cycleRunningHere() {
  return inProcess;
}

/** Records an external cron call (shown on the dashboard as "last cron"). */
export async function markCronCall() {
  await AutomationLockModel.updateOne({ key: 'news-worker' }, { $set: { lastCronAt: new Date() } }, { upsert: true }).catch((err: any) => {
    if (err?.code !== 11000) throw err;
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
    lastCronAt: lock?.lastCronAt || null,
    lockHeld: Boolean(lock && lock.lockedUntil && new Date(lock.lockedUntil) > new Date()),
    cronConfigured: Boolean(env.newsCronSecret),
  };
}
