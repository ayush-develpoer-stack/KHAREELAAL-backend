import type { Request, Response } from 'express';
import { ScheduledJobModel } from '../models';
import * as schedulerService from '../services/scheduler.service';
import { ApiError } from '../utils/ApiError';
import { buildPaginationMeta, parsePagination, sendSuccess } from '../utils/response';

export async function schedulerStatus(_req: Request, res: Response) {
  const [counts] = await Promise.all([
    ScheduledJobModel.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  sendSuccess(res, { ...schedulerService.getSchedulerStatus(), counts: Object.fromEntries(counts.map((c) => [c._id, c.count])) });
}

export async function listJobs(req: Request, res: Response) {
  const { page, limit, skip } = parsePagination(req.query as Record<string, unknown>, { limit: 20, max: 100 });
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const filter: Record<string, any> = status && ['pending', 'processing', 'completed', 'failed', 'cancelled'].includes(status) ? { status } : {};
  const [items, total] = await Promise.all([
    ScheduledJobModel.find(filter).sort({ runAt: -1 }).skip(skip).limit(limit).populate('article', 'title slug status').populate('createdBy', 'name').lean(),
    ScheduledJobModel.countDocuments(filter),
  ]);
  sendSuccess(res, items, 200, { pagination: buildPaginationMeta(page, limit, total) });
}

/** Re-queue a failed job (article must still be in 'scheduled' state). */
export async function retryJob(req: Request, res: Response) {
  const job = await ScheduledJobModel.findById(String(req.params.id));
  if (!job) throw ApiError.notFound('Job not found');
  if (job.status !== 'failed') throw ApiError.conflict('Only failed jobs can be retried');
  try {
    job.set({ status: 'pending', active: true, runAt: new Date(), attempts: 0, lastError: '', completedAt: undefined });
    await job.save();
  } catch (err: any) {
    if (err?.code === 11000) throw ApiError.conflict('Another job is already active for this article');
    throw err;
  }
  void schedulerService.runSchedulerTick();
  sendSuccess(res, job.toJSON());
}

export async function runSchedulerNow(_req: Request, res: Response) {
  const processed = await schedulerService.runSchedulerTick();
  sendSuccess(res, { processed });
}
