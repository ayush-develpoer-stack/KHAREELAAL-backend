import type { Request } from 'express';
import { Types } from 'mongoose';
import { hasStaffSession } from '../middleware/auth';
import { AnalyticsEventModel, ArticleModel, ArticleViewModel } from '../models';
import { privacyHash } from '../utils/privacy';
import { publicFilter } from './article.service';

/** A repeat view of the same article by the same visitor within this window is not counted again. */
const ARTICLE_DEDUP_MS = 30 * 60_000;
/** Accidental double requests for the same page (reloads, prefetch races). */
const PAGE_DEDUP_MS = 30_000;

const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegrambot|preview|headless|lighthouse|pingdom|uptime|curl|wget|python-requests|axios|node-fetch|go-http-client|java\/|httpclient|scrapy|semrush|ahrefs|mj12|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot/i;

export function istDay(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function deviceOf(ua: string): 'mobile' | 'tablet' | 'desktop' | 'unknown' {
  if (!ua) return 'unknown';
  if (/ipad|tablet|(android(?!.*mobile))/i.test(ua)) return 'tablet';
  if (/mobi|iphone|android/i.test(ua)) return 'mobile';
  return 'desktop';
}

function referrerHost(referrer: string | undefined, ownHosts: string[]): string {
  if (!referrer) return '';
  try {
    const host = new URL(referrer).hostname.replace(/^www\./, '');
    return ownHosts.includes(host) ? '' : host.slice(0, 120);
  } catch {
    return '';
  }
}

export interface TrackInput {
  articleId?: string;
  path: string;
  visitorId?: string;
  referrer?: string;
  lang?: 'hi' | 'en';
}

interface Context {
  visitorHash: string;
  device: ReturnType<typeof deviceOf>;
  referrerHost: string;
  day: string;
  now: Date;
}

/**
 * Builds the anonymous context or returns null when the hit must not be counted:
 * bots, newsroom staff (valid dashboard session), Do-Not-Track/GPC is respected by the client.
 */
async function contextFor(req: Request, input: TrackInput, ownHosts: string[]): Promise<Context | null> {
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT_UA.test(ua)) return null;
  if (req.get('purpose') === 'prefetch' || req.get('sec-purpose')?.includes('prefetch')) return null;
  if (await hasStaffSession(req)) return null;
  const raw = input.visitorId || `${req.ip}|${ua}|${istDay()}`;
  return {
    visitorHash: privacyHash(raw, 'visitor'),
    device: deviceOf(ua),
    referrerHost: referrerHost(input.referrer, ownHosts),
    day: istDay(),
    now: new Date(),
  };
}

async function isNewVisitor(visitorHash: string): Promise<boolean> {
  return !(await AnalyticsEventModel.exists({ visitorHash }));
}

export async function trackPageview(req: Request, input: TrackInput, ownHosts: string[]): Promise<{ counted: boolean }> {
  const ctx = await contextFor(req, input, ownHosts);
  if (!ctx) return { counted: false };
  const recent = await AnalyticsEventModel.exists({ visitorHash: ctx.visitorHash, path: input.path, at: { $gte: new Date(ctx.now.getTime() - PAGE_DEDUP_MS) } });
  if (recent) return { counted: false };
  const newVisitor = await isNewVisitor(ctx.visitorHash);
  await AnalyticsEventModel.create({ path: input.path, visitorHash: ctx.visitorHash, day: ctx.day, at: ctx.now, newVisitor, referrerHost: ctx.referrerHost, device: ctx.device, lang: input.lang || 'hi' });
  return { counted: true };
}

/** Article page: records the page view and, if not a repeat within 30 minutes, an article view. */
export async function trackArticleView(req: Request, input: TrackInput & { articleId: string }, ownHosts: string[]): Promise<{ counted: boolean }> {
  const ctx = await contextFor(req, input, ownHosts);
  if (!ctx) return { counted: false };
  const article = await ArticleModel.findOne(publicFilter({ _id: input.articleId })).select('_id').lean();
  if (!article) return { counted: false };
  const articleId = new Types.ObjectId(input.articleId);

  const lastView = await ArticleViewModel.findOne({ visitorHash: ctx.visitorHash, article: articleId }).sort({ at: -1 }).select('at').lean();
  if (lastView && ctx.now.getTime() - lastView.at.getTime() < ARTICLE_DEDUP_MS) return { counted: false };

  const newVisitor = await isNewVisitor(ctx.visitorHash);
  const unique = !lastView;
  await Promise.all([
    ArticleViewModel.create({ article: articleId, visitorHash: ctx.visitorHash, day: ctx.day, at: ctx.now, unique, newVisitor, referrerHost: ctx.referrerHost, device: ctx.device, lang: input.lang || 'hi' }),
    AnalyticsEventModel.create({ path: input.path, visitorHash: ctx.visitorHash, day: ctx.day, at: ctx.now, newVisitor, referrerHost: ctx.referrerHost, device: ctx.device, lang: input.lang || 'hi' }),
    // timestamps: false, so a view never changes the article's updatedAt.
    ArticleModel.updateOne({ _id: articleId }, { $inc: { views: 1, ...(unique ? { uniqueViews: 1 } : {}) }, $set: { lastViewedAt: ctx.now } }, { timestamps: false }),
  ]);
  return { counted: true };
}
