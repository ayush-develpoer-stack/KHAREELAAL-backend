import type { Request, Response } from 'express';
import type { SocialPlatform } from '../models';
import { recordAudit } from '../services/audit.service';
import * as social from '../services/social/social.service';
import { buildPaginationMeta, sendSuccess } from '../utils/response';

const id = (req: Request) => String(req.params.id);
const platform = (req: Request) => String(req.params.platform) as SocialPlatform;
const actor = (req: Request) => ({ id: req.user!.id });

export async function overview(_req: Request, res: Response) {
  sendSuccess(res, await social.socialOverview());
}

export async function settings(_req: Request, res: Response) {
  sendSuccess(res, await social.getSocialSettings());
}

export async function updateSettings(req: Request, res: Response) {
  const s = await social.updateSocialSettings(req.body, actor(req));
  await recordAudit(req, 'social.settings', 'SocialSettings', String(s._id), { fields: Object.keys(req.body) });
  sendSuccess(res, s);
}

export async function accounts(_req: Request, res: Response) {
  sendSuccess(res, await social.listAccounts());
}

export async function connect(req: Request, res: Response) {
  const a = await social.connectAccount(platform(req), req.body, actor(req));
  // Never log or return the token; only the platform and account id.
  await recordAudit(req, 'social.connect', 'SocialAccount', String(a._id), { platform: platform(req), externalId: a.externalId });
  sendSuccess(res, (await social.listAccounts()).find((x) => x.platform === platform(req)));
}

/** Connect with META_ACCESS_TOKEN / FACEBOOK_PAGE_ID / INSTAGRAM_ACCOUNT_ID from the server environment. */
export async function connectServer(req: Request, res: Response) {
  const a = await social.connectFromServerEnv(platform(req), actor(req));
  await recordAudit(req, 'social.connect', 'SocialAccount', String(a._id), { platform: platform(req), externalId: a.externalId, source: 'server_env' });
  sendSuccess(res, (await social.listAccounts()).find((x) => x.platform === platform(req)));
}

export async function disconnect(req: Request, res: Response) {
  await social.disconnectAccount(platform(req));
  await recordAudit(req, 'social.disconnect', 'SocialAccount', platform(req));
  sendSuccess(res, (await social.listAccounts()).find((x) => x.platform === platform(req)));
}

export async function setEnabled(req: Request, res: Response) {
  await social.setAccountEnabled(platform(req), req.body.enabled);
  await recordAudit(req, req.body.enabled ? 'social.platform_on' : 'social.platform_off', 'SocialAccount', platform(req));
  sendSuccess(res, (await social.listAccounts()).find((x) => x.platform === platform(req)));
}

export async function check(req: Request, res: Response) {
  sendSuccess(res, await social.checkAccount(platform(req)));
}

export async function posts(req: Request, res: Response) {
  const r = await social.listPosts((req.validatedQuery || {}) as Parameters<typeof social.listPosts>[0]);
  sendSuccess(res, r.items, 200, { pagination: buildPaginationMeta(r.page, r.limit, r.total) });
}

export async function post(req: Request, res: Response) {
  sendSuccess(res, await social.getPostDetail(id(req)));
}

export async function updatePost(req: Request, res: Response) {
  sendSuccess(res, await social.updatePost(id(req), req.body, actor(req)));
}

export async function regenerate(req: Request, res: Response) {
  sendSuccess(res, await social.regeneratePost(id(req), actor(req)));
}

export async function approve(req: Request, res: Response) {
  const p = await social.approvePost(id(req), actor(req));
  await recordAudit(req, 'social.approve', 'SocialPost', id(req), { platform: p.platform });
  sendSuccess(res, p);
}

export async function publishNow(req: Request, res: Response) {
  const p = await social.publishPostNow(id(req), actor(req), req.body?.confirmNotPublished);
  await recordAudit(req, 'social.publish', 'SocialPost', id(req), { platform: p.platform, status: p.status });
  sendSuccess(res, p);
}

export async function retry(req: Request, res: Response) {
  const p = await social.retryPost(id(req), actor(req), req.body?.confirmNotPublished);
  await recordAudit(req, 'social.retry', 'SocialPost', id(req), { platform: p.platform });
  sendSuccess(res, p);
}

export async function cancel(req: Request, res: Response) {
  const p = await social.cancelPost(id(req));
  await recordAudit(req, 'social.cancel', 'SocialPost', id(req), { platform: p.platform });
  sendSuccess(res, p);
}

export async function markPublished(req: Request, res: Response) {
  const p = await social.markPublished(id(req), req.body.url, actor(req));
  await recordAudit(req, 'social.mark_published', 'SocialPost', id(req), { platform: p.platform });
  sendSuccess(res, p);
}

export async function articles(req: Request, res: Response) {
  const r = await social.recentArticles((req.validatedQuery || {}) as { page?: number; limit?: number });
  sendSuccess(res, r.items, 200, { pagination: buildPaginationMeta(r.page, r.limit, r.total) });
}

export async function createForArticle(req: Request, res: Response) {
  const r = await social.createPostsForArticle(id(req), { actor: actor(req), manual: true });
  await recordAudit(req, 'social.create_posts', 'Article', id(req), { created: r.created });
  sendSuccess(res, r, r.created ? 201 : 200);
}
