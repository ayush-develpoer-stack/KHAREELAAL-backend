import os from 'node:os';
import { Types } from 'mongoose';
import {
  ArticleModel,
  AutomationCounterModel,
  SOCIAL_PLATFORMS,
  SocialAccountModel,
  SocialPostModel,
  SocialSettingsModel,
  type SocialPlatform,
  type SocialPostDocument,
} from '../../models';
import { ApiError } from '../../utils/ApiError';
import { logger } from '../../utils/logger';
import { notifyPermission } from '../notification.service';
import { istDay, istDayStart } from '../newsAutomation/settings';
import { aiContent, composeText, pickLanguage, sensitivityOf, templateContent, type SocialArticle } from './content';
import { env } from '../../config/env';
import { PLATFORM_REQUIREMENTS, PlatformError, publishToPlatform, resolveMetaPageToken, verifyAccount } from './platforms';
import { decryptToken, encryptToken, socialCryptoReady } from './tokenCrypto';

export interface SocialActor {
  id: string;
}

const WORKER_ID = `${os.hostname()}:${process.pid}`;
/** A claim older than this means the process died mid-request: the outcome is unknown. */
const STALE_CLAIM_MS = 10 * 60_000;

/* ------------------------------------------------------------- settings ---- */

export async function getSocialSettings() {
  const existing = await SocialSettingsModel.findOne({ key: 'social' });
  if (existing) return existing;
  try {
    return await SocialSettingsModel.create({ key: 'social' });
  } catch (err: any) {
    if (err?.code === 11000) return (await SocialSettingsModel.findOne({ key: 'social' }))!;
    throw err;
  }
}

export async function updateSocialSettings(input: Record<string, unknown>, actor: SocialActor) {
  const settings = await getSocialSettings();
  const allowed = ['enabled', 'autoPublish', 'manualApproval', 'aiCaptions', 'retryFailed', 'maxAttempts', 'defaultHashtags', 'language', 'dailyLimitPerPlatform', 'maxArticleAgeHours'];
  for (const k of allowed) if (input[k] !== undefined) settings.set(k, input[k]);
  settings.set('updatedBy', actor.id);
  await settings.save();
  return settings;
}

/* -------------------------------------------------------------- alerts ---- */

async function socialAlert(key: string, title: string, message: string) {
  try {
    try {
      await AutomationCounterModel.create({ key: `alert:${istDay()}:social:${key}`.slice(0, 200), count: 1 });
    } catch (err: any) {
      if (err?.code === 11000) return;
      throw err;
    }
    logger.warn(`Social alert: ${title} — ${message}`);
    await notifyPermission('social.manage', { type: 'social_alert', title: title.slice(0, 200), message: message.slice(0, 1000), link: '/social/posts?status=failed' });
  } catch (err) {
    logger.error('Social: raising an alert failed', err);
  }
}

/* ------------------------------------------------------------ accounts ---- */

export async function listAccounts() {
  const docs = await SocialAccountModel.find().lean();
  return SOCIAL_PLATFORMS.map((platform) => {
    const a: any = docs.find((d) => d.platform === platform);
    const expiresSoon = a?.tokenExpiresAt ? new Date(a.tokenExpiresAt).getTime() - Date.now() < 7 * 86400_000 : false;
    return {
      platform,
      ...PLATFORM_REQUIREMENTS[platform],
      connected: Boolean(a?.connected),
      enabled: Boolean(a?.enabled),
      externalId: a?.externalId || '',
      name: a?.name || '',
      pageId: a?.pageId || '',
      tokenLast4: a?.tokenLast4 || '',
      tokenExpiresAt: a?.tokenExpiresAt || null,
      tokenExpiresSoon: expiresSoon,
      needsReconnect: Boolean(a?.needsReconnect),
      connectedAt: a?.connectedAt || null,
      lastCheckedAt: a?.lastCheckedAt || null,
      lastPublishedAt: a?.lastPublishedAt || null,
      lastError: a?.lastError || '',
      serverAllowed: env.socialPublishingAllowed[platform],
      status: !a?.connected
        ? platform === 'linkedin'
          ? 'access_required'
          : 'not_connected'
        : a.needsReconnect
          ? 'reconnect_needed'
          : !env.socialPublishingAllowed[platform]
            ? 'disabled_by_server'
            : a.enabled
              ? 'active'
              : 'connected_off',
    };
  });
}

function platformError(err: unknown): ApiError {
  if (err instanceof PlatformError) return new ApiError(err.opts.httpStatus && err.opts.httpStatus >= 500 ? 502 : 400, err.message, err.code);
  if (err instanceof ApiError) return err;
  return new ApiError(502, 'The platform could not be reached. Try again later.', 'PLATFORM_ERROR');
}

/**
 * Connects an account with an access token the administrator generated in the platform's official
 * developer tools. The token is verified against the platform, encrypted, and never returned.
 */
export async function connectAccount(platform: SocialPlatform, input: { accessToken: string; externalId?: string; tokenExpiresAt?: Date | null }, actor: SocialActor) {
  if (!socialCryptoReady()) {
    throw new ApiError(503, 'Set SOCIAL_TOKEN_SECRET (32+ random characters) in the backend environment before connecting accounts.', 'SOCIAL_NOT_CONFIGURED');
  }
  let token = input.accessToken.trim();
  const externalId = (input.externalId || '').trim();
  let verified;
  try {
    if (platform === 'facebook' || platform === 'instagram') {
      // A user token (e.g. from Graph API Explorer) is turned into the Page token for the configured Page.
      const pageHint = platform === 'facebook' ? externalId || serverId('facebook') : serverId('facebook');
      token = (await resolveMetaPageToken(token, pageHint)).token;
    }
    verified = await verifyAccount(platform, token, externalId);
  } catch (err) {
    throw platformError(err);
  }
  const expiresAt = verified.tokenExpiresAt !== undefined ? verified.tokenExpiresAt : input.tokenExpiresAt || null;
  const account = await SocialAccountModel.findOneAndUpdate(
    { platform },
    {
      $set: {
        connected: true,
        externalId: verified.externalId,
        name: verified.name,
        pageId: verified.pageId || '',
        tokenEnc: encryptToken(token),
        tokenLast4: token.slice(-4),
        tokenExpiresAt: expiresAt,
        connectedAt: new Date(),
        connectedBy: actor.id,
        lastCheckedAt: new Date(),
        lastError: '',
        needsReconnect: false,
      },
      // A newly connected platform stays OFF until an editor switches it on.
      $setOnInsert: { platform, enabled: false },
    },
    { upsert: true, new: true },
  );
  return account;
}

const NUMERIC_ID = /^\d{5,25}$/;

/** Page / Instagram ids from the server environment (ignored when malformed). */
function serverId(platform: 'facebook' | 'instagram'): string {
  const v = platform === 'facebook' ? env.FACEBOOK_PAGE_ID : env.INSTAGRAM_ACCOUNT_ID;
  return v && NUMERIC_ID.test(v) ? v : '';
}

/**
 * Connects Facebook / Instagram with META_ACCESS_TOKEN from the server environment, pinned to
 * FACEBOOK_PAGE_ID / INSTAGRAM_ACCOUNT_ID. The token never leaves the server.
 */
export async function connectFromServerEnv(platform: SocialPlatform, actor: SocialActor) {
  if (platform !== 'facebook' && platform !== 'instagram') throw new ApiError(400, 'Server credentials exist only for Facebook and Instagram.', 'BAD_PLATFORM');
  if (!env.META_ACCESS_TOKEN) throw new ApiError(409, 'META_ACCESS_TOKEN is not set in the backend environment.', 'SERVER_TOKEN_MISSING');
  return connectAccount(platform, { accessToken: env.META_ACCESS_TOKEN, externalId: serverId(platform) }, actor);
}

type ConfigState = 'configured' | 'missing' | 'invalid';

/** Which social variables the server has. Values are never returned, only their state. */
export function socialServerConfig() {
  const state = (v: string | undefined, valid: (x: string) => boolean = () => true): ConfigState => (!v ? 'missing' : valid(v) ? 'configured' : 'invalid');
  const flag = (v: string | undefined): ConfigState => (!v ? 'missing' : /^(true|false|1|0|yes|no|on|off)$/i.test(v) ? 'configured' : 'invalid');
  return {
    variables: {
      SOCIAL_TOKEN_SECRET: state(env.SOCIAL_TOKEN_SECRET, (x) => x.length >= 32),
      META_APP_ID: state(env.META_APP_ID, (x) => /^\d{5,25}$/.test(x)),
      META_APP_SECRET: state(env.META_APP_SECRET, (x) => /^[a-f0-9]{32}$/i.test(x)),
      META_ACCESS_TOKEN: state(env.META_ACCESS_TOKEN, (x) => /^[A-Za-z0-9._\-|%]{20,4096}$/.test(x)),
      FACEBOOK_PAGE_ID: state(env.FACEBOOK_PAGE_ID, (x) => NUMERIC_ID.test(x)),
      INSTAGRAM_ACCOUNT_ID: state(env.INSTAGRAM_ACCOUNT_ID, (x) => NUMERIC_ID.test(x)),
      FACEBOOK_PUBLISHING_ENABLED: flag(env.FACEBOOK_PUBLISHING_ENABLED),
      INSTAGRAM_PUBLISHING_ENABLED: flag(env.INSTAGRAM_PUBLISHING_ENABLED),
    } as Record<string, ConfigState>,
    graphVersion: env.META_GRAPH_VERSION,
    serverToken: Boolean(env.META_ACCESS_TOKEN),
    facebookPageId: serverId('facebook'),
    instagramAccountId: serverId('instagram'),
    publishingAllowed: env.socialPublishingAllowed,
  };
}

export async function disconnectAccount(platform: SocialPlatform) {
  await SocialAccountModel.updateOne(
    { platform },
    { $set: { connected: false, enabled: false, tokenEnc: '', tokenLast4: '', tokenExpiresAt: null, needsReconnect: false, lastError: '' } },
  );
  // Nothing waits for a disconnected platform: queued posts return to the approval queue.
  await SocialPostModel.updateMany({ platform, status: 'queued' }, { $set: { status: 'pending_approval', approvalReason: 'The account was disconnected', nextAttemptAt: null } });
}

export async function setAccountEnabled(platform: SocialPlatform, enabled: boolean) {
  const account = await SocialAccountModel.findOne({ platform });
  if (!account?.connected) throw new ApiError(409, 'Connect the account first.', 'SOCIAL_NOT_CONNECTED');
  if (enabled && !env.socialPublishingAllowed[platform]) {
    throw new ApiError(409, `Publishing to ${PLATFORM_REQUIREMENTS[platform].label} is switched off on the server (${platform.toUpperCase()}_PUBLISHING_ENABLED=false).`, 'DISABLED_BY_SERVER');
  }
  account.enabled = enabled;
  await account.save();
  return account;
}

/** Re-checks a stored token against the platform (e.g. after fixing permissions). */
export async function checkAccount(platform: SocialPlatform) {
  const account = await SocialAccountModel.findOne({ platform }).select('+tokenEnc');
  if (!account?.connected) throw new ApiError(409, 'Connect the account first.', 'SOCIAL_NOT_CONNECTED');
  try {
    const v = await verifyAccount(platform, decryptToken(account.tokenEnc), account.externalId);
    account.set({ name: v.name, lastCheckedAt: new Date(), lastError: '', needsReconnect: false, ...(v.tokenExpiresAt !== undefined ? { tokenExpiresAt: v.tokenExpiresAt } : {}) });
    await account.save();
    return { ok: true, message: `Connected as ${v.name}` };
  } catch (err) {
    const e = platformError(err);
    account.set({ lastCheckedAt: new Date(), lastError: e.message, needsReconnect: err instanceof PlatformError ? Boolean(err.opts.reconnect) : account.needsReconnect });
    await account.save();
    return { ok: false, message: e.message };
  }
}

async function activePlatforms(): Promise<SocialPlatform[]> {
  const docs = await SocialAccountModel.find({ connected: true, enabled: true, needsReconnect: false }).select('platform').lean();
  return docs.map((d) => d.platform as SocialPlatform).filter((p) => env.socialPublishingAllowed[p]);
}

/* --------------------------------------------------------------- posts ---- */

async function loadArticle(articleId: string): Promise<SocialArticle | null> {
  if (!Types.ObjectId.isValid(articleId)) return null;
  return (await ArticleModel.findById(articleId)
    .select('+contentText title subtitle excerpt slug status publishedAt isTestData aiGenerated featuredImage category tags en ai.sensitivity ai.requiresEditorVerification')
    .populate('category', 'name englishName')
    .populate('tags', 'name')
    .lean()) as unknown as SocialArticle | null;
}

/**
 * Creates the social posts for a PUBLISHED article on every enabled, connected platform.
 * Idempotent: an article gets at most one post per platform (unique index). Never throws for the
 * automatic trigger; manual calls get clear errors.
 */
export async function createPostsForArticle(articleId: string, opts: { actor?: SocialActor | null; manual?: boolean } = {}) {
  const settings = await getSocialSettings();
  if (!opts.manual && !settings.enabled) return { created: 0, reason: 'Social media automation is off' };
  const article = await loadArticle(articleId);
  if (!article) throw new ApiError(404, 'Article not found');
  if (article.status !== 'published') throw new ApiError(409, 'Only published articles can be shared on social media.', 'NOT_PUBLISHED');
  if (article.isTestData) throw new ApiError(409, 'Development test data is never shared.', 'TEST_DATA');
  if (!opts.manual && article.publishedAt && Date.now() - new Date(article.publishedAt).getTime() > settings.maxArticleAgeHours * 3600_000) {
    return { created: 0, reason: 'The article is older than the configured limit' };
  }

  const platforms = await activePlatforms();
  if (!platforms.length) {
    if (opts.manual) throw new ApiError(409, 'No social account is connected and switched on.', 'NO_ACTIVE_PLATFORM');
    return { created: 0, reason: 'No active platform' };
  }
  const existing = await SocialPostModel.find({ article: article._id as Types.ObjectId, platform: { $in: platforms } }).select('platform').lean();
  const todo = platforms.filter((p) => !existing.some((e) => e.platform === p));
  if (!todo.length) return { created: 0, reason: 'Posts already exist for this article' };

  const lang = pickLanguage(article, settings.language as 'hi' | 'en');
  const sensitive = sensitivityOf(article);
  const needsEditor = Boolean(article.ai?.requiresEditorVerification) || sensitive.length > 0;
  const manualMode = settings.manualApproval || !settings.autoPublish;
  const approvalReason = needsEditor
    ? `Sensitive story (${sensitive.join(', ') || 'editor verification'}): an editor must approve every social post.`
    : manualMode
      ? 'Manual approval mode'
      : '';
  const ai = settings.aiCaptions ? await aiContent(article, todo, lang) : null;

  const docs = todo.map((platform) => {
    const base = templateContent(article, platform, lang, settings.defaultHashtags || []);
    const fromAi = ai?.posts[platform];
    const noImage = platform === 'instagram' && !base.imageUrl;
    return {
      article: article._id,
      platform,
      caption: fromAi?.caption?.trim() || base.caption,
      hashtags: fromAi ? fromAi.hashtags.map((t) => t.replace(/^#/, '')).filter(Boolean).slice(0, 15) : base.hashtags,
      link: base.link,
      imageUrl: base.imageUrl,
      imageText: ai?.imageText || base.imageText,
      generatedBy: fromAi ? 'ai' : 'template',
      aiProvider: fromAi ? ai!.provider : '',
      aiModel: fromAi ? ai!.model : '',
      status: noImage ? 'skipped' : approvalReason ? 'pending_approval' : 'queued',
      approvalReason,
      error: noImage ? 'Instagram needs a JPEG image and this article has no usable featured image (agency images are excluded). Add an image to the article and click Regenerate.' : '',
      errorCode: noImage ? 'NO_IMAGE' : '',
      maxAttempts: settings.maxAttempts,
      nextAttemptAt: noImage || approvalReason ? null : new Date(),
      createdBy: opts.actor?.id,
    };
  });

  let created = 0;
  try {
    const res = await SocialPostModel.insertMany(docs as any[], { ordered: false });
    created = res.length;
  } catch (err: any) {
    // Another instance created some of them at the same moment: the unique index kept one each.
    created = err?.insertedDocs?.length ?? err?.result?.insertedCount ?? 0;
    if (err?.code !== 11000 && !err?.writeErrors?.every?.((w: any) => w?.code === 11000 || w?.err?.code === 11000)) throw err;
  }
  if (created && docs.some((d) => d.status === 'pending_approval')) {
    void notifyPermission('social.publish', { type: 'social_approval', title: 'Social posts waiting for approval', message: article.title.slice(0, 200), link: '/social/posts?status=pending_approval' });
  }
  if (docs.some((d) => d.status === 'queued')) triggerSocialSoon();
  return { created, reason: '' };
}

/** Called after an article is published (manually or by the scheduler). Never throws. */
export function onArticlePublished(articleId: unknown) {
  setImmediate(() => {
    createPostsForArticle(String(articleId), { manual: false }).catch((err) => logger.error(`Social: could not create posts for article ${articleId}`, err));
  });
}

async function getPost(id: string) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Post not found');
  const post = await SocialPostModel.findById(id);
  if (!post) throw ApiError.notFound('Post not found');
  return post;
}

const EDITABLE = new Set(['pending_approval', 'queued', 'failed', 'skipped']);

export async function updatePost(id: string, input: { caption?: string; hashtags?: string[]; imageText?: string }, actor: SocialActor) {
  const post = await getPost(id);
  if (!EDITABLE.has(post.status)) throw new ApiError(409, `A ${post.status} post cannot be edited.`, 'NOT_EDITABLE');
  if (post.outcomeUnknown) throw new ApiError(409, 'This post may already be live on the platform. Check it first, then mark it published or confirm it is not live.', 'OUTCOME_UNKNOWN');
  if (input.caption !== undefined) post.caption = input.caption.trim();
  if (input.hashtags !== undefined) post.hashtags = [...new Set(input.hashtags.map((t) => t.replace(/^#/, '').trim()).filter(Boolean))].slice(0, 15);
  if (input.imageText !== undefined) post.imageText = input.imageText.trim();
  post.editedBy = actor.id as any;
  await post.save();
  return post;
}

/** Rebuilds the caption from the current article (e.g. after adding a featured image). */
export async function regeneratePost(id: string, actor: SocialActor) {
  const post = await getPost(id);
  if (!EDITABLE.has(post.status) || post.outcomeUnknown) throw new ApiError(409, 'Only unpublished posts can be regenerated.', 'NOT_EDITABLE');
  const article = await loadArticle(String(post.article));
  if (!article || article.status !== 'published') throw new ApiError(409, 'The article is no longer published.', 'NOT_PUBLISHED');
  const settings = await getSocialSettings();
  const lang = pickLanguage(article, settings.language as 'hi' | 'en');
  const platform = post.platform as SocialPlatform;
  const base = templateContent(article, platform, lang, settings.defaultHashtags || []);
  const ai = settings.aiCaptions ? await aiContent(article, [platform], lang) : null;
  const fromAi = ai?.posts[platform];
  post.set({
    caption: fromAi?.caption?.trim() || base.caption,
    hashtags: fromAi ? fromAi.hashtags.map((t) => t.replace(/^#/, '')).slice(0, 15) : base.hashtags,
    link: base.link,
    imageUrl: base.imageUrl,
    imageText: ai?.imageText || base.imageText,
    generatedBy: fromAi ? 'ai' : 'template',
    aiProvider: fromAi ? ai!.provider : '',
    aiModel: fromAi ? ai!.model : '',
    editedBy: actor.id,
  });
  if (post.status === 'skipped' && (platform !== 'instagram' || base.imageUrl)) {
    post.set({ status: 'pending_approval', error: '', errorCode: '', approvalReason: post.approvalReason || 'Regenerated: review before publishing' });
  }
  await post.save();
  return post;
}

async function assertArticlePublished(post: SocialPostDocument) {
  const article = await ArticleModel.findById(post.article).select('status').lean();
  if (!article || article.status !== 'published') {
    post.set({ status: 'cancelled', error: 'The article is no longer published.', errorCode: 'NOT_PUBLISHED', nextAttemptAt: null });
    await post.save();
    throw new ApiError(409, 'The article is no longer published, so the post was cancelled.', 'NOT_PUBLISHED');
  }
}

export async function approvePost(id: string, actor: SocialActor, trigger = true) {
  const post = await getPost(id);
  if (post.status !== 'pending_approval') throw new ApiError(409, `Only posts waiting for approval can be approved (this one is ${post.status}).`, 'BAD_STATUS');
  await assertArticlePublished(post);
  post.set({ status: 'queued', approvedBy: actor.id, approvedAt: new Date(), nextAttemptAt: new Date() });
  await post.save();
  if (trigger) triggerSocialSoon();
  return post;
}

/**
 * Retry a failed post. If the earlier attempt may have reached the platform (timeout / interrupted),
 * the editor must confirm it is NOT live, otherwise a duplicate could be created.
 */
export async function retryPost(id: string, actor: SocialActor, confirmNotPublished = false, trigger = true) {
  const post = await getPost(id);
  if (post.status !== 'failed') throw new ApiError(409, `Only failed posts can be retried (this one is ${post.status}).`, 'BAD_STATUS');
  if (post.outcomeUnknown && !confirmNotPublished) {
    throw new ApiError(409, 'The last attempt may have reached the platform. Check the account first; retry only if the post is not there.', 'OUTCOME_UNKNOWN');
  }
  await assertArticlePublished(post);
  post.set({ status: 'queued', outcomeUnknown: false, nextAttemptAt: new Date(), approvedBy: post.approvedBy || actor.id, approvedAt: post.approvedAt || new Date(), attempts: Math.min(post.attempts, Math.max(0, post.maxAttempts - 1)) });
  await post.save();
  if (trigger) triggerSocialSoon();
  return post;
}

/** Publishes one post now (approving it if needed) and returns the real result. */
export async function publishPostNow(id: string, actor: SocialActor, confirmNotPublished = false) {
  let post = await getPost(id);
  if (post.status === 'published') throw new ApiError(409, 'This post is already published.', 'ALREADY_PUBLISHED');
  const account = await SocialAccountModel.findOne({ platform: post.platform }).lean();
  if (!account?.connected || !account.enabled || !env.socialPublishingAllowed[post.platform as SocialPlatform]) {
    throw new ApiError(409, `${PLATFORM_REQUIREMENTS[post.platform as SocialPlatform].label} is not connected or is switched off.`, 'PLATFORM_DISABLED');
  }
  if (post.status === 'pending_approval') post = await approvePost(id, actor, false);
  else if (post.status === 'failed') post = await retryPost(id, actor, confirmNotPublished, false);
  else if (post.status !== 'queued') throw new ApiError(409, `A ${post.status} post cannot be published.`, 'BAD_STATUS');
  else {
    await assertArticlePublished(post);
    // "Publish now" skips the remaining back-off of an automatic retry.
    await SocialPostModel.updateOne({ _id: post._id, status: 'queued' }, { $set: { nextAttemptAt: new Date() } });
  }
  const outcome = await processOne(String(post._id));
  if (outcome === 'busy') {
    // Another worker claimed it first: wait for its result instead of sending it twice.
    const until = Date.now() + 30_000;
    while (Date.now() < until) {
      const p = await getPost(id);
      if (p.status !== 'publishing' && p.status !== 'queued') return p;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return getPost(id);
}

export async function cancelPost(id: string) {
  const post = await getPost(id);
  if (!['pending_approval', 'queued', 'failed', 'skipped'].includes(post.status)) throw new ApiError(409, `A ${post.status} post cannot be cancelled.`, 'BAD_STATUS');
  post.set({ status: 'cancelled', nextAttemptAt: null });
  await post.save();
  return post;
}

/** For posts whose outcome was unknown and turned out to be live: record the real URL. */
export async function markPublished(id: string, url: string, actor: SocialActor) {
  const post = await getPost(id);
  if (post.status !== 'failed' || !post.outcomeUnknown) throw new ApiError(409, 'Only posts with an unknown outcome can be marked as published.', 'BAD_STATUS');
  post.set({ status: 'published', url, outcomeUnknown: false, error: '', errorCode: '', publishedAt: new Date(), editedBy: actor.id });
  post.history.push({ at: new Date(), ok: true, code: 'CONFIRMED_BY_EDITOR', message: 'An editor confirmed the post is live' } as any);
  await post.save();
  return post;
}

/* -------------------------------------------------------------- worker ---- */

function nextIstMidnight(): Date {
  return new Date(istDayStart().getTime() + 86400_000);
}

/**
 * Sends one queued post. The atomic claim (queued → publishing) guarantees that only one worker
 * instance ever sends a given post. Never throws.
 */
export async function processOne(postId: string): Promise<'published' | 'failed' | 'requeued' | 'skipped' | 'busy'> {
  const now = new Date();
  const post = await SocialPostModel.findOneAndUpdate(
    { _id: postId, status: 'queued', $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
    { $set: { status: 'publishing', claimedBy: WORKER_ID, claimedAt: now }, $inc: { attempts: 1 } },
    { new: true },
  );
  if (!post) return 'busy';
  const platform = post.platform as SocialPlatform;
  const finish = async (set: Record<string, unknown>, attempt: { ok: boolean; code?: string; message?: string; httpStatus?: number }) => {
    await SocialPostModel.updateOne(
      { _id: post._id, status: 'publishing', claimedBy: WORKER_ID },
      { $set: { ...set, claimedBy: '' }, $push: { history: { $each: [{ at: new Date(), ...attempt }], $slice: -20 } } },
    );
  };

  try {
    const article = await ArticleModel.findById(post.article).select('status title subtitle excerpt en').lean();
    if (!article || article.status !== 'published') {
      await finish({ status: 'cancelled', error: 'The article is no longer published.', errorCode: 'NOT_PUBLISHED' }, { ok: false, code: 'NOT_PUBLISHED' });
      return 'skipped';
    }
    const account = await SocialAccountModel.findOne({ platform }).select('+tokenEnc');
    if (!account?.connected || !account.enabled || account.needsReconnect || !env.socialPublishingAllowed[platform]) {
      await finish({ status: 'pending_approval', attempts: Math.max(0, post.attempts - 1), approvalReason: 'The platform was switched off or needs reconnecting', nextAttemptAt: null }, { ok: false, code: 'PLATFORM_DISABLED' });
      return 'skipped';
    }
    const settings = await getSocialSettings();
    const publishedToday = await SocialPostModel.countDocuments({ platform, status: 'published', publishedAt: { $gte: istDayStart() } });
    if (publishedToday >= settings.dailyLimitPerPlatform) {
      await finish({ status: 'queued', attempts: Math.max(0, post.attempts - 1), nextAttemptAt: nextIstMidnight(), error: `Daily limit for ${platform} reached (${settings.dailyLimitPerPlatform}); waiting until tomorrow.`, errorCode: 'DAILY_LIMIT' }, { ok: false, code: 'DAILY_LIMIT' });
      return 'requeued';
    }

    const token = decryptToken(account.tokenEnc);
    const lang = /\/en\/news\//.test(post.link) ? 'en' : 'hi';
    const a: any = article;
    const result = await publishToPlatform(
      platform,
      { externalId: account.externalId, pageId: account.pageId },
      token,
      {
        text: composeText(post.caption, post.hashtags),
        caption: post.caption,
        hashtags: post.hashtags,
        link: post.link,
        imageUrl: post.imageUrl,
        title: (lang === 'en' ? a.en?.title : a.title) || a.title,
        description: ((lang === 'en' ? a.en?.excerpt : a.excerpt) || a.subtitle || '').slice(0, 250),
      },
      post.containerId || undefined,
    );
    await finish(
      { status: 'published', externalId: result.externalId, url: result.url, containerId: result.containerId || post.containerId, publishedAt: new Date(), error: '', errorCode: '', outcomeUnknown: false, nextAttemptAt: null },
      { ok: true, code: 'PUBLISHED' },
    );
    await SocialAccountModel.updateOne({ platform }, { $set: { lastPublishedAt: new Date(), lastError: '' } });
    logger.info(`Social: published ${platform} post for article ${post.article}`);
    return 'published';
  } catch (err) {
    const settings = await getSocialSettings().catch(() => null);
    const pe = err instanceof PlatformError ? err : null;
    const code = pe?.code || (err instanceof ApiError ? err.code : 'ERROR');
    const message = (err as Error).message.slice(0, 900);
    const containerId = (err as { containerId?: string }).containerId;
    if (pe?.opts.reconnect) {
      await SocialAccountModel.updateOne({ platform }, { $set: { needsReconnect: true, lastError: message } });
      void socialAlert(`reconnect:${platform}`, `${PLATFORM_REQUIREMENTS[platform].label}: reconnect needed`, message);
    }
    if (code === 'NO_IMAGE') {
      await finish({ status: 'skipped', error: message, errorCode: code, nextAttemptAt: null }, { ok: false, code, message });
      return 'skipped';
    }
    if (pe?.opts.outcomeUnknown) {
      await finish({ status: 'failed', outcomeUnknown: true, error: `${message} The post may be live: check the account before retrying.`, errorCode: code, nextAttemptAt: null, ...(containerId ? { containerId } : {}) }, { ok: false, code, message, httpStatus: pe.opts.httpStatus });
      void socialAlert(`unknown:${post._id}`, `${PLATFORM_REQUIREMENTS[platform].label}: publishing outcome unknown`, message);
      return 'failed';
    }
    const canRetry = Boolean(pe?.opts.retryable) && (settings?.retryFailed ?? true) && post.attempts < post.maxAttempts;
    if (canRetry) {
      await finish({ status: 'queued', error: `Attempt ${post.attempts} failed: ${message} Retrying automatically.`, errorCode: code, nextAttemptAt: new Date(Date.now() + 2 ** post.attempts * 2 * 60_000), ...(containerId ? { containerId } : {}) }, { ok: false, code, message, httpStatus: pe?.opts.httpStatus });
      return 'requeued';
    }
    await finish({ status: 'failed', error: message, errorCode: code, nextAttemptAt: null, ...(containerId ? { containerId } : {}) }, { ok: false, code, message, httpStatus: pe?.opts.httpStatus });
    void socialAlert(`failed:${platform}:${code}`, `${PLATFORM_REQUIREMENTS[platform].label}: post failed`, message);
    return 'failed';
  }
}

let running = false;

/** Sends due posts (oldest first, one at a time). Safe on several instances (per-post claims). */
export async function processSocialQueue(max = 10): Promise<Record<string, number>> {
  const counts: Record<string, number> = { published: 0, failed: 0, requeued: 0, skipped: 0, busy: 0, recovered: 0 };
  if (running) return counts;
  running = true;
  try {
    // A claim that never finished (process restarted mid-request): the outcome is unknown.
    const stale = await SocialPostModel.updateMany(
      { status: 'publishing', claimedAt: { $lt: new Date(Date.now() - STALE_CLAIM_MS) } },
      { $set: { status: 'failed', outcomeUnknown: true, claimedBy: '', error: 'The publishing attempt was interrupted. Check the account before retrying.', errorCode: 'INTERRUPTED' } },
    );
    counts.recovered = stale.modifiedCount;
    const platforms = await activePlatforms();
    if (!platforms.length) return counts;
    const due = await SocialPostModel.find({ status: 'queued', platform: { $in: platforms }, $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: new Date() } }] })
      .sort({ createdAt: 1 })
      .limit(max)
      .select('_id')
      .lean();
    for (const p of due) counts[await processOne(String(p._id))] += 1;
    return counts;
  } catch (err) {
    logger.error('Social: queue processing failed', err);
    return counts;
  } finally {
    running = false;
  }
}

export function triggerSocialSoon() {
  setImmediate(() => void processSocialQueue());
}

let timer: NodeJS.Timeout | null = null;
export function startSocialWorker(intervalMs = 60_000) {
  if (timer) return;
  timer = setInterval(() => void processSocialQueue(), intervalMs);
  timer.unref?.();
}
export function stopSocialWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

/* ------------------------------------------------------------- queries ---- */

export async function listPosts(q: { status?: string; platform?: string; article?: string; search?: string; page?: number; limit?: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status === 'failed' ? { $in: ['failed'] } : q.status;
  if (q.platform) filter.platform = q.platform;
  if (q.article && Types.ObjectId.isValid(q.article)) filter.article = new Types.ObjectId(q.article);
  if (q.search) {
    const ids = await ArticleModel.find({ title: { $regex: q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }).select('_id').limit(200).lean();
    filter.article = { $in: ids.map((d) => d._id) };
  }
  const page = Math.max(1, q.page || 1);
  const limit = Math.min(100, Math.max(1, q.limit || 20));
  const [items, total] = await Promise.all([
    SocialPostModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('article', 'title slug status publishedAt').populate('approvedBy', 'name').lean(),
    SocialPostModel.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}

export async function getPostDetail(id: string) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Post not found');
  const post = await SocialPostModel.findById(id).populate('article', 'title slug status publishedAt featuredImage').populate('approvedBy', 'name').populate('editedBy', 'name').lean();
  if (!post) throw ApiError.notFound('Post not found');
  return { ...post, preview: composeText(post.caption, post.hashtags) };
}

/** Recently published articles with their social status per platform (for "Create posts"). */
export async function recentArticles(q: { page?: number; limit?: number }) {
  const page = Math.max(1, q.page || 1);
  const limit = Math.min(50, Math.max(1, q.limit || 20));
  const filter: Record<string, unknown> = { status: 'published', isTestData: { $ne: true } };
  const [articles, total] = await Promise.all([
    ArticleModel.find(filter).sort({ publishedAt: -1 }).skip((page - 1) * limit).limit(limit).select('title slug publishedAt featuredImage.url').lean(),
    ArticleModel.countDocuments(filter),
  ]);
  const posts = await SocialPostModel.find({ article: { $in: articles.map((a) => a._id) } }).select('article platform status url').lean();
  return {
    items: articles.map((a) => ({ ...a, posts: posts.filter((p) => String(p.article) === String(a._id)).map((p) => ({ _id: p._id, platform: p.platform, status: p.status, url: p.url })) })),
    total,
    page,
    limit,
  };
}

export async function socialOverview() {
  const [settings, accounts, byStatus, today] = await Promise.all([
    getSocialSettings(),
    listAccounts(),
    SocialPostModel.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    SocialPostModel.aggregate([{ $match: { status: 'published', publishedAt: { $gte: istDayStart() } } }, { $group: { _id: '$platform', n: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(byStatus.map((r: any) => [r._id, r.n]));
  const lastByPlatform = await Promise.all(
    SOCIAL_PLATFORMS.map((p) => SocialPostModel.findOne({ platform: p, status: { $in: ['published', 'failed'] } }).sort({ updatedAt: -1 }).select('status url error updatedAt publishedAt').lean()),
  );
  return {
    settings,
    configured: socialCryptoReady(),
    server: socialServerConfig(),
    accounts: accounts.map((a, i) => ({ ...a, lastPost: lastByPlatform[i] || null, publishedToday: today.find((t: any) => t._id === a.platform)?.n || 0 })),
    counts: {
      pendingApproval: counts.pending_approval || 0,
      queued: (counts.queued || 0) + (counts.publishing || 0),
      published: counts.published || 0,
      failed: counts.failed || 0,
      skipped: counts.skipped || 0,
      cancelled: counts.cancelled || 0,
    },
  };
}
