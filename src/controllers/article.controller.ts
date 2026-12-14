import type { Request, Response } from 'express';
import { can } from '../middleware/auth';
import * as articleService from '../services/article.service';
import * as publishService from '../services/publish.service';
import type { WorkflowActor } from '../services/publish.service';
import { ApiError } from '../utils/ApiError';
import { parseIstDateTime } from '../utils/date';
import { sendSuccess } from '../utils/response';

export function actorOf(req: Request): WorkflowActor {
  return { id: req.user!.id, name: req.user!.name, permissions: req.user!.permissions };
}

const id = (req: Request) => String(req.params.id);

/* ----- public ----- */

export async function listPublic(req: Request, res: Response) {
  const { items, meta, context } = await articleService.listPublicArticles(req.validatedQuery || {});
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
  sendSuccess(res, items, 200, { pagination: meta, ...context });
}

export async function homepage(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
  sendSuccess(res, await articleService.getHomepageData());
}

export async function getBySlug(req: Request, res: Response) {
  const data = await articleService.getPublishedArticleBySlug(String(req.params.slug));
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
  sendSuccess(res, data);
}

/* ----- dashboard ----- */

export async function listAdmin(req: Request, res: Response) {
  const { items, meta, groups } = await articleService.listAdminArticles(req.validatedQuery || {}, actorOf(req));
  sendSuccess(res, items, 200, groups ? { pagination: meta, groups } : { pagination: meta });
}

export async function getOne(req: Request, res: Response) {
  sendSuccess(res, await articleService.getArticleForAdmin(id(req), actorOf(req)));
}

export async function history(req: Request, res: Response) {
  await articleService.getArticleForAdmin(id(req), actorOf(req)); // visibility check
  sendSuccess(res, await publishService.getHistory(id(req)));
}

const FLAG_FIELDS = ['isFeatured', 'isTrending', 'isBreaking', 'isSpecial'] as const;

/** Homepage flags need articles.flags; without it they are dropped from the input. */
function withoutUnauthorisedFlags(req: Request) {
  const body = { ...req.body };
  if (!can(req, 'articles.flags')) for (const f of FLAG_FIELDS) delete body[f];
  return body;
}

export async function create(req: Request, res: Response) {
  sendSuccess(res, await articleService.createArticle(withoutUnauthorisedFlags(req), actorOf(req)), 201);
}

export async function update(req: Request, res: Response) {
  sendSuccess(res, await articleService.updateArticle(id(req), withoutUnauthorisedFlags(req), actorOf(req)));
}

export async function remove(req: Request, res: Response) {
  await publishService.deleteArticle(id(req));
  sendSuccess(res, { deleted: true });
}

export async function setFlags(req: Request, res: Response) {
  sendSuccess(res, await articleService.setArticleFlags(id(req), req.body, req.user!.id));
}

export async function reviewTranslation(req: Request, res: Response) {
  sendSuccess(res, await articleService.reviewTranslation(id(req), actorOf(req)));
}

/* ----- workflow ----- */

/** Runs a workflow step and answers with the fresh article. */
function step(run: (req: Request, actor: WorkflowActor) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    const actor = actorOf(req);
    await run(req, actor);
    sendSuccess(res, await articleService.getArticleForAdmin(id(req), actor));
  };
}

export const submit = step((req, a) => publishService.submitForReview(id(req), a, req.body.note));
export const startReview = step((req, a) => publishService.startReview(id(req), a));
export const requestChanges = step((req, a) => publishService.requestChanges(id(req), a, req.body.reason));
export const reject = step((req, a) => publishService.reject(id(req), a, req.body.reason));
export const editorApprove = step((req, a) => publishService.editorApprove(id(req), a, req.body.note));
export const adminApprove = step((req, a) => publishService.adminApprove(id(req), a, req.body.approveAiContent, req.body.note));
export const publish = step((req, a) => publishService.publishNow(id(req), a, req.body?.approveAiContent));
export const unpublish = step((req, a) => publishService.unpublish(id(req), a, req.body?.note));
export const archive = step((req, a) => publishService.archive(id(req), a));
export const restore = step((req, a) => publishService.restore(id(req), a));
export const unschedule = step((req, a) => publishService.unschedule(id(req), a));
export const assign = step((req, a) => publishService.assign(id(req), req.body.userId, a, req.body.note));
export const schedule = step(async (req, a) => {
  const runAt = parseIstDateTime(req.body.scheduledAt);
  if (!runAt) throw ApiError.badRequest('Invalid date/time');
  await publishService.schedule(id(req), runAt, a, req.body.approveAiContent);
});
