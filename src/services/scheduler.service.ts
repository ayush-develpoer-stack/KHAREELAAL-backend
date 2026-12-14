import os from 'node:os';
import { env } from '../config/env';
import { isDatabaseReady } from '../config/db';
import { ScheduledJobModel, type ScheduledJobDocument } from '../models';
import { logger } from '../utils/logger';
import { executePublishJob } from './publish.service';

/**
 * Database-backed scheduler.
 * - Jobs are documents in MongoDB, so pending work survives restarts and deploys.
 * - A worker polls on an interval (the interval only *checks* the queue; publish times
 *   come from the database, never from in-memory timers).
 * - Jobs are claimed with an atomic findOneAndUpdate, so multiple server instances can
 *   run safely; a crashed worker's lock expires and the job is retried.
 * - Failures retry with exponential backoff up to maxAttempts, then become "failed".
 */

const WORKER_ID = `${os.hostname()}:${process.pid}`;
const LOCK_TIMEOUT_MS = 5 * 60_000;
const MAX_JOBS_PER_TICK = 25;

let timer: NodeJS.Timeout | null = null;
let running = false;
let lastTickAt: Date | null = null;
let lastTickError: string | null = null;

async function claimNextJob(): Promise<ScheduledJobDocument | null> {
  const now = new Date();
  return ScheduledJobModel.findOneAndUpdate(
    {
      active: true,
      $or: [
        { status: 'pending', runAt: { $lte: now } },
        // Recover jobs whose worker died mid-processing.
        { status: 'processing', lockedAt: { $lte: new Date(now.getTime() - LOCK_TIMEOUT_MS) } },
      ],
    },
    { $set: { status: 'processing', lockedAt: now, lockedBy: WORKER_ID }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, returnDocument: 'after' },
  );
}

async function processJob(job: ScheduledJobDocument) {
  try {
    const outcome = await executePublishJob(job);
    await ScheduledJobModel.updateOne(
      { _id: job._id, lockedBy: WORKER_ID },
      {
        $set: { status: 'completed', active: false, completedAt: new Date(), lastError: outcome === 'skipped' ? 'Skipped: article was no longer scheduled' : '' },
        $unset: { lockedAt: '', lockedBy: '' },
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const exhausted = job.attempts >= job.maxAttempts;
    const backoffMs = Math.min(30 * 60_000, 2 ** job.attempts * 30_000);
    logger.error(`Scheduler: job ${job._id} attempt ${job.attempts} failed: ${message}`);
    await ScheduledJobModel.updateOne(
      { _id: job._id, lockedBy: WORKER_ID },
      exhausted
        ? { $set: { status: 'failed', active: false, lastError: message, completedAt: new Date() }, $unset: { lockedAt: '', lockedBy: '' } }
        : { $set: { status: 'pending', runAt: new Date(Date.now() + backoffMs), lastError: message }, $unset: { lockedAt: '', lockedBy: '' } },
    );
  }
}

export async function runSchedulerTick(): Promise<number> {
  if (running || !isDatabaseReady()) return 0;
  running = true;
  let processed = 0;
  try {
    for (; processed < MAX_JOBS_PER_TICK; processed += 1) {
      const job = await claimNextJob();
      if (!job) break;
      await processJob(job);
    }
    lastTickError = null;
  } catch (err) {
    lastTickError = err instanceof Error ? err.message : String(err);
    logger.error('Scheduler tick failed', err);
  } finally {
    lastTickAt = new Date();
    running = false;
  }
  return processed;
}

export function startScheduler() {
  if (!env.SCHEDULER_ENABLED) {
    logger.warn('Scheduler disabled (SCHEDULER_ENABLED=false)');
    return;
  }
  if (timer) return;
  logger.info(`Scheduler started (worker ${WORKER_ID}, interval ${env.SCHEDULER_INTERVAL_MS}ms)`);
  // Run immediately on boot so jobs that came due while the server was down are published right away.
  void runSchedulerTick();
  timer = setInterval(() => void runSchedulerTick(), env.SCHEDULER_INTERVAL_MS);
  timer.unref();
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function getSchedulerStatus() {
  return {
    enabled: env.SCHEDULER_ENABLED,
    running: Boolean(timer),
    workerId: WORKER_ID,
    intervalMs: env.SCHEDULER_INTERVAL_MS,
    lastTickAt,
    lastTickError,
  };
}
