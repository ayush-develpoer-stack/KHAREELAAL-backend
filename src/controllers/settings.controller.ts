import type { Request, Response } from 'express';
import { can } from '../middleware/auth';
import { recordAudit } from '../services/audit.service';
import * as settingsService from '../services/settings.service';
import { ApiError } from '../utils/ApiError';
import { sendSuccess } from '../utils/response';

export async function getPublicSettings(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  sendSuccess(res, await settingsService.getPublicSettings());
}

export async function getSettings(_req: Request, res: Response) {
  sendSuccess(res, await settingsService.getSettings());
}

/** settings.manage may change everything; seo.manage alone may only change the "seo" block. */
export async function updateSettings(req: Request, res: Response) {
  if (!can(req, 'settings.manage')) {
    const keys = Object.keys(req.body);
    if (keys.some((k) => k !== 'seo')) throw ApiError.forbidden('You can only change SEO settings');
  }
  const result = await settingsService.updateSettings(req.body);
  await recordAudit(req, 'settings.update', 'WebsiteSettings', 'site', { fields: Object.keys(req.body) });
  sendSuccess(res, result);
}
