import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../config/env';
import { ArticleModel, CategoryModel, NewsletterCampaignModel, NewsletterSubscriberModel, type SubscriberStatus } from '../models';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { privacyHash, randomToken, sha256, timingSafeEqualStr } from '../utils/privacy';
import { buildPaginationMeta } from '../utils/response';
import { escapeRegex } from '../utils/slug';
import { assertEmailConfigured, emailLayout, escapeHtml, RESEND_BATCH_LIMIT, sendBatch, sendEmail, type EmailMessage } from './email.service';
import { getSettings } from './settings.service';

const CONFIRM_TTL_MS = 48 * 3600_000;
const RESEND_CONFIRM_AFTER_MS = 10 * 60_000;

export const NEWSLETTER_CONSENT_TEXT = 'मैं ईमेल पर न्यूज़लेटर पाने के लिए सहमत हूँ। मैं किसी भी ईमेल में दिए लिंक से कभी भी सदस्यता समाप्त कर सकता/सकती हूँ।';

function siteUrl() {
  return env.frontendOrigins[0] || 'http://localhost:3000';
}

/* ----------------------------------------------------------------------------
 * Signed unsubscribe links (nothing secret stored per subscriber)
 * ------------------------------------------------------------------------- */

function unsubscribeSignature(id: string): string {
  return crypto.createHmac('sha256', env.JWT_SECRET).update(`unsubscribe:${id}`).digest('base64url').slice(0, 32);
}

export function unsubscribeLinks(id: string, lang: 'hi' | 'en' = 'hi') {
  const q = `u=${id}&s=${unsubscribeSignature(id)}`;
  return {
    page: `${siteUrl()}/${lang}/newsletter/unsubscribe?${q}`,
    oneClick: `${siteUrl()}/api/newsletter/unsubscribe/one-click?${q}`,
  };
}

/* ----------------------------------------------------------------------------
 * Public: subscribe / confirm / unsubscribe
 * ------------------------------------------------------------------------- */

export interface SubscribeInput {
  email: string;
  name?: string;
  categories?: string[];
  language?: 'hi' | 'en';
  consent: boolean;
  source?: string;
}

async function sendConfirmation(sub: { _id: unknown; email: string; name?: string | null; language?: string | null }, token: string) {
  const settings = await getSettings().catch(() => null);
  const siteName = settings?.siteName || env.NEWSLETTER_FROM_NAME;
  const lang = sub.language === 'en' ? 'en' : 'hi';
  const url = `${siteUrl()}/${lang}/newsletter/confirm?token=${encodeURIComponent(token)}`;
  await sendEmail({
    to: sub.email,
    subject: lang === 'en' ? `Confirm your ${siteName} newsletter subscription` : `${siteName} न्यूज़लेटर: सदस्यता की पुष्टि करें`,
    html: emailLayout({
      title: 'Confirm subscription',
      siteName,
      siteUrl: siteUrl(),
      bodyHtml:
        lang === 'en'
          ? `<p>Please confirm that you want to receive the ${escapeHtml(siteName)} newsletter.</p><p><a href="${escapeHtml(url)}" style="display:inline-block;background:#c8102e;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Confirm subscription</a></p><p>If you did not ask for this, ignore this email; you will not be subscribed.</p>`
          : `<p>कृपया पुष्टि करें कि आप ${escapeHtml(siteName)} का न्यूज़लेटर ईमेल पर पाना चाहते हैं।</p><p><a href="${escapeHtml(url)}" style="display:inline-block;background:#c8102e;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">सदस्यता की पुष्टि करें</a></p><p>यदि आपने यह अनुरोध नहीं किया, तो इस ईमेल को अनदेखा करें; आपकी सदस्यता नहीं होगी।</p>`,
      footerHtml: lang === 'en' ? 'This link is valid for 48 hours.' : 'यह लिंक 48 घंटे तक मान्य है।',
    }),
  });
}

/**
 * Always answers the same way whether or not the address is already subscribed, so the
 * form cannot be used to find out who reads the newsletter.
 */
export async function subscribe(input: SubscribeInput, ip: string) {
  if (!input.consent) throw ApiError.badRequest('कृपया ईमेल पाने की सहमति दें');
  const categories = input.categories?.length ? (await CategoryModel.find({ _id: { $in: input.categories }, isActive: true }).select('_id').lean()).map((c) => c._id) : [];
  const existing = await NewsletterSubscriberModel.findOne({ email: input.email });
  const generic = { status: 'confirmation_sent' as const, emailAvailable: env.resendConfigured };

  if (existing?.status === 'active') return generic;
  if (existing?.status === 'pending' && existing.confirmationSentAt && Date.now() - existing.confirmationSentAt.getTime() < RESEND_CONFIRM_AFTER_MS) {
    return generic;
  }

  const token = randomToken(24);
  const sub = existing ?? new NewsletterSubscriberModel({ email: input.email });
  sub.name = input.name || sub.name || '';
  sub.categories = categories as any;
  sub.language = input.language || 'hi';
  sub.status = 'pending';
  sub.set('confirmTokenHash', sha256(token));
  sub.set('confirmTokenExpires', new Date(Date.now() + CONFIRM_TTL_MS));
  sub.consent = { at: new Date(), text: NEWSLETTER_CONSENT_TEXT, source: input.source || 'website', ipHash: privacyHash(ip || '', 'newsletter') } as any;
  await sub.save();

  if (!env.resendConfigured) {
    logger.warn('Newsletter subscription stored as pending: Resend is not configured, no confirmation email sent');
    return generic;
  }
  try {
    await sendConfirmation(sub, token);
    sub.confirmationSentAt = new Date();
    await sub.save();
  } catch (err) {
    logger.error('Newsletter confirmation email failed', err);
    throw ApiError.unavailable('पुष्टि ईमेल नहीं भेजा जा सका। कृपया कुछ देर बाद प्रयास करें।', 'EMAIL_SEND_FAILED');
  }
  return generic;
}

export async function confirm(token: string) {
  const sub = await NewsletterSubscriberModel.findOne({ confirmTokenHash: sha256(token) }).select('+confirmTokenExpires');
  if (!sub || !sub.confirmTokenExpires || sub.confirmTokenExpires < new Date()) {
    throw ApiError.badRequest('पुष्टि लिंक अमान्य है या उसकी समय-सीमा समाप्त हो गई है। कृपया फिर से सदस्यता लें।');
  }
  sub.status = 'active';
  sub.confirmedAt = new Date();
  sub.unsubscribedAt = undefined;
  sub.set('confirmTokenHash', undefined);
  sub.set('confirmTokenExpires', undefined);
  await sub.save();
  return { status: 'active' as const, email: sub.email };
}

export async function unsubscribe(id: string, signature: string) {
  if (!Types.ObjectId.isValid(id) || !timingSafeEqualStr(signature, unsubscribeSignature(id))) {
    throw ApiError.badRequest('सदस्यता समाप्त करने का लिंक अमान्य है');
  }
  const sub = await NewsletterSubscriberModel.findById(id);
  // Idempotent: unknown or already unsubscribed addresses get the same answer.
  if (sub && sub.status !== 'unsubscribed') {
    sub.status = 'unsubscribed';
    sub.unsubscribedAt = new Date();
    await sub.save();
  }
  return { status: 'unsubscribed' as const };
}

/* ----------------------------------------------------------------------------
 * Dashboard: subscribers
 * ------------------------------------------------------------------------- */

export async function listSubscribers(query: { page?: number; limit?: number; status?: SubscriberStatus; q?: string; category?: string }) {
  const page = query.page || 1;
  const limit = Math.min(query.limit || 25, 100);
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.category) filter.categories = new Types.ObjectId(query.category);
  if (query.q) filter.$or = [{ email: { $regex: escapeRegex(query.q), $options: 'i' } }, { name: { $regex: escapeRegex(query.q), $options: 'i' } }];
  const [items, total, counts] = await Promise.all([
    NewsletterSubscriberModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('categories', 'name').lean(),
    NewsletterSubscriberModel.countDocuments(filter),
    NewsletterSubscriberModel.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  return { items, meta: buildPaginationMeta(page, limit, total), counts: Object.fromEntries(counts.map((c) => [c._id, c.count])) };
}

export async function exportSubscribersCsv(status?: SubscriberStatus) {
  const subs = await NewsletterSubscriberModel.find(status ? { status } : {}).sort({ createdAt: 1 }).populate('categories', 'name').lean();
  const cell = (v: unknown) => {
    let s = v instanceof Date ? v.toISOString() : String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [
    ['Email', 'Name', 'Status', 'Language', 'Categories', 'Subscribed at', 'Confirmed at', 'Unsubscribed at', 'Consent at'],
    ...subs.map((s) => [s.email, s.name, s.status, s.language, (s.categories as any[]).map((c) => c?.name).join('; '), s.createdAt, s.confirmedAt, s.unsubscribedAt, s.consent?.at]),
  ];
  return `﻿${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

export async function deleteSubscriber(id: string) {
  const res = await NewsletterSubscriberModel.deleteOne({ _id: id });
  if (!res.deletedCount) throw ApiError.notFound('Subscriber not found');
}

/* ----------------------------------------------------------------------------
 * Dashboard: campaigns
 * ------------------------------------------------------------------------- */

export interface CampaignInput {
  subject: string;
  previewText?: string;
  intro?: string;
  articles?: string[];
  categories?: string[];
}

export async function listCampaigns() {
  return NewsletterCampaignModel.find().sort({ createdAt: -1 }).limit(100).populate('createdBy sentBy', 'name').lean();
}

export async function getCampaign(id: string) {
  const c = await NewsletterCampaignModel.findById(id).populate('articles', 'title slug status').populate('categories', 'name').lean();
  if (!c) throw ApiError.notFound('Newsletter not found');
  return c;
}

export async function createCampaign(input: CampaignInput, userId: string) {
  const c = await NewsletterCampaignModel.create({ ...input, createdBy: userId });
  return getCampaign(String(c._id));
}

export async function updateCampaign(id: string, input: Partial<CampaignInput>) {
  const c = await NewsletterCampaignModel.findById(id);
  if (!c) throw ApiError.notFound('Newsletter not found');
  if (c.status !== 'draft') throw ApiError.conflict('A newsletter that has been sent cannot be edited', 'CAMPAIGN_LOCKED');
  c.set(input);
  await c.save();
  return getCampaign(id);
}

export async function deleteCampaign(id: string) {
  const c = await NewsletterCampaignModel.findById(id);
  if (!c) throw ApiError.notFound('Newsletter not found');
  if (c.status === 'sending') throw ApiError.conflict('A newsletter that is being sent cannot be deleted', 'CAMPAIGN_SENDING');
  await c.deleteOne();
}

function audienceFilter(categories: unknown[]) {
  // Development seed subscribers (isTestData) never receive real campaigns.
  const filter: Record<string, unknown> = { status: 'active', isTestData: { $ne: true } };
  // Subscribers with no category preference receive every newsletter.
  if (categories.length) filter.$or = [{ categories: { $in: categories } }, { categories: { $size: 0 } }];
  return filter;
}

export async function audienceSize(categories: string[] = []) {
  return NewsletterSubscriberModel.countDocuments(audienceFilter(categories.map((c) => new Types.ObjectId(c))));
}

async function renderCampaign(campaign: { subject: string; previewText?: string | null; intro?: string | null; articles?: unknown[] }, recipient: { id: string; language?: string | null }) {
  const settings = await getSettings().catch(() => null);
  const siteName = settings?.siteName || env.NEWSLETTER_FROM_NAME;
  const lang = recipient.language === 'en' ? 'en' : 'hi';
  const articles = campaign.articles?.length
    ? await ArticleModel.find({ _id: { $in: campaign.articles }, status: 'published' }).select('title excerpt slug featuredImage en.title en.excerpt en.status').lean()
    : [];
  // Keep the order chosen in the dashboard.
  const order = (campaign.articles || []).map(String);
  articles.sort((a, b) => order.indexOf(String(a._id)) - order.indexOf(String(b._id)));

  const introHtml = (campaign.intro || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const cards = articles
    .map((a: any) => {
      const useEn = lang === 'en' && a.en?.status === 'reviewed';
      const title = useEn ? a.en.title : a.title;
      const excerpt = useEn ? a.en.excerpt : a.excerpt;
      const url = `${siteUrl()}/${useEn ? 'en' : 'hi'}/news/${encodeURIComponent(a.slug)}?utm_source=newsletter&utm_medium=email`;
      const img = a.featuredImage?.url
        ? `<a href="${escapeHtml(url)}"><img src="${escapeHtml(a.featuredImage.url.replace('/upload/', '/upload/c_fill,w_552,h_310,q_auto,f_auto/'))}" alt="${escapeHtml(a.featuredImage.alt || title)}" width="552" style="width:100%;max-width:552px;height:auto;border-radius:6px;display:block"></a>`
        : '';
      return `<div style="margin:20px 0;padding-bottom:20px;border-bottom:1px solid #eee">${img}<h2 style="font-size:19px;line-height:1.4;margin:12px 0 6px"><a href="${escapeHtml(url)}" style="color:#171717;text-decoration:none">${escapeHtml(title)}</a></h2>${excerpt ? `<p style="margin:0;color:#444">${escapeHtml(excerpt)}</p>` : ''}</div>`;
    })
    .join('');
  const links = unsubscribeLinks(recipient.id, lang);
  const preheader = campaign.previewText ? `<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(campaign.previewText)}</div>` : '';
  const html = emailLayout({
    title: campaign.subject,
    siteName,
    siteUrl: siteUrl(),
    bodyHtml: `${preheader}${introHtml}${cards}`,
    footerHtml:
      lang === 'en'
        ? `You receive this because you subscribed to the ${escapeHtml(siteName)} newsletter. <a href="${escapeHtml(links.page)}">Unsubscribe</a>`
        : `आपको यह ईमेल इसलिए मिला क्योंकि आपने ${escapeHtml(siteName)} न्यूज़लेटर की सदस्यता ली है। <a href="${escapeHtml(links.page)}">सदस्यता समाप्त करें</a>`,
  });
  const text = [campaign.intro || '', ...articles.map((a: any) => `${a.title}\n${siteUrl()}/hi/news/${a.slug}`), `Unsubscribe: ${links.page}`].join('\n\n');
  return {
    html,
    text,
    headers: { 'List-Unsubscribe': `<${links.oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}

export async function previewCampaign(id: string) {
  const campaign = await NewsletterCampaignModel.findById(id).lean();
  if (!campaign) throw ApiError.notFound('Newsletter not found');
  const { html } = await renderCampaign(campaign, { id: '000000000000000000000000', language: 'hi' });
  return { subject: campaign.subject, html, audience: await audienceSize((campaign.categories || []).map(String)) };
}

export async function sendTest(id: string, to: string) {
  assertEmailConfigured();
  const campaign = await NewsletterCampaignModel.findById(id);
  if (!campaign) throw ApiError.notFound('Newsletter not found');
  const rendered = await renderCampaign(campaign, { id: '000000000000000000000000', language: 'hi' });
  await sendEmail({ to, subject: `[TEST] ${campaign.subject}`, ...rendered });
  campaign.testSentTo = [...new Set([...(campaign.testSentTo || []), to])].slice(-10);
  await campaign.save();
  return { sent: true, to };
}

/**
 * Starts sending a campaign in the background. Recipients are processed in batches of
 * 100 (Resend's batch limit), one request at a time with the configured gap, each batch
 * with an idempotency key so a retried request never sends twice.
 */
export async function sendCampaign(id: string, userId: string) {
  assertEmailConfigured();
  const draft = await NewsletterCampaignModel.findById(id).lean();
  if (!draft) throw ApiError.notFound('Newsletter not found');
  if (!draft.articles?.length && !draft.intro?.trim()) throw ApiError.badRequest('Add a message or at least one article to the newsletter');
  const filter = audienceFilter(draft.categories || []);
  const recipients = await NewsletterSubscriberModel.countDocuments(filter);
  if (!recipients) throw ApiError.badRequest('There are no active subscribers in this selection');
  if (recipients > env.NEWSLETTER_MAX_RECIPIENTS) {
    throw ApiError.conflict(`Recipients (${recipients}) exceed the limit of ${env.NEWSLETTER_MAX_RECIPIENTS}. Narrow the list by choosing categories, or raise the limit.`, 'TOO_MANY_RECIPIENTS');
  }
  // Atomic draft → sending: two clicks can never send twice.
  const campaign = await NewsletterCampaignModel.findOneAndUpdate(
    { _id: id, status: 'draft' },
    { $set: { status: 'sending', sentBy: userId, sendStartedAt: new Date(), 'stats.recipients': recipients, 'stats.accepted': 0, 'stats.failed': 0, lastError: '' } },
    { returnDocument: 'after' },
  );
  if (!campaign) throw ApiError.conflict('This newsletter is already being sent or has been sent', 'CAMPAIGN_LOCKED');

  setImmediate(() => {
    deliver(String(campaign._id), filter).catch((err) => logger.error(`Campaign ${id} delivery crashed`, err));
  });
  return getCampaign(id);
}

async function deliver(id: string, filter: Record<string, unknown>) {
  const campaign = await NewsletterCampaignModel.findById(id).lean();
  if (!campaign) return;
  let accepted = 0;
  let failed = 0;
  let lastError = '';
  let batchNo = 0;
  let lastId: Types.ObjectId | null = null;

  for (;;) {
    // Re-query each batch: someone who unsubscribes mid-send is skipped.
    const page: { _id: Types.ObjectId; email: string; language?: string | null }[] = await NewsletterSubscriberModel.find(lastId ? { ...filter, _id: { $gt: lastId } } : filter)
      .select('_id email language')
      .sort({ _id: 1 })
      .limit(RESEND_BATCH_LIMIT)
      .lean();
    if (!page.length) break;
    lastId = page[page.length - 1]._id;
    batchNo += 1;
    const messages: EmailMessage[] = [];
    for (const s of page) {
      const rendered = await renderCampaign(campaign, { id: String(s._id), language: s.language });
      messages.push({ to: s.email, subject: campaign.subject, ...rendered });
    }
    try {
      const ids = await sendBatch(messages, `campaign-${id}-batch-${batchNo}`);
      accepted += ids.length;
      failed += messages.length - ids.length;
      await NewsletterSubscriberModel.updateMany({ _id: { $in: page.map((p) => p._id) } }, { $set: { lastSentAt: new Date() } });
    } catch (err) {
      failed += messages.length;
      lastError = (err as Error).message.slice(0, 500);
      logger.error(`Campaign ${id} batch ${batchNo} failed`, err);
      // Authentication/configuration errors will fail every batch: stop early.
      if ((err as ApiError).code === 'EMAIL_AUTH' || (err as ApiError).code === 'EMAIL_NOT_CONFIGURED') break;
    }
    await NewsletterCampaignModel.updateOne({ _id: id }, { $set: { 'stats.accepted': accepted, 'stats.failed': failed, lastError } });
  }

  const status = accepted === 0 ? 'failed' : failed > 0 ? 'partially_sent' : 'sent';
  await NewsletterCampaignModel.updateOne({ _id: id }, { $set: { status, sentAt: new Date(), 'stats.accepted': accepted, 'stats.failed': failed, lastError } });
  logger.info(`Campaign ${id}: ${status} (${accepted} accepted, ${failed} failed)`);
}

/** A send interrupted by a restart must not stay "sending" forever. */
export async function recoverInterruptedCampaigns() {
  const res = await NewsletterCampaignModel.updateMany(
    { status: 'sending', sendStartedAt: { $lt: new Date(Date.now() - 60 * 60_000) } },
    { $set: { status: 'partially_sent', lastError: 'Sending was interrupted by a server restart' } },
  );
  if (res.modifiedCount) logger.warn(`Newsletter: marked ${res.modifiedCount} interrupted campaign(s) as partially sent`);
}

export async function newsletterStats() {
  const counts = await NewsletterSubscriberModel.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]);
  return { ...Object.fromEntries(counts.map((c) => [c._id, c.count])), emailConfigured: env.resendConfigured, maxRecipients: env.NEWSLETTER_MAX_RECIPIENTS };
}
