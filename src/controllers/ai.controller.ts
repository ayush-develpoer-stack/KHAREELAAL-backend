import type { Request, Response } from 'express';
import * as aiService from '../services/ai.service';
import { sendSuccess } from '../utils/response';
import { actorOf } from './article.controller';

export async function aiStatus(_req: Request, res: Response) {
  sendSuccess(res, await aiService.getAiStatus());
}

export async function aiGenerate(req: Request, res: Response) {
  const article = await aiService.generateArticleDraft(req.body, actorOf(req));
  sendSuccess(res, article, 201);
}

export async function aiRegenerate(req: Request, res: Response) {
  sendSuccess(res, await aiService.regenerateField(req.body, req.user!.id));
}

export async function aiTranslate(req: Request, res: Response) {
  sendSuccess(res, await aiService.translateArticle(String(req.body.articleId), actorOf(req)));
}

export async function aiUsage(req: Request, res: Response) {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  sendSuccess(res, await aiService.getAiUsageStats(days));
}
