import type { Request, Response } from 'express';
import * as seoService from '../services/seo.service';
import { sendSuccess } from '../utils/response';

export async function sitemap(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=300');
  sendSuccess(res, await seoService.getSitemapData());
}

export async function newsSitemap(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=120');
  sendSuccess(res, await seoService.getNewsSitemapData());
}

export async function feed(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=120');
  sendSuccess(res, await seoService.getFeedData());
}
