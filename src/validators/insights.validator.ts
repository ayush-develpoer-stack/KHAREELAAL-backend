import { z } from 'zod';
import { SUBSCRIBER_STATUSES } from '../models/NewsletterSubscriber';
import { EXPORT_TYPES, RANGE_PRESETS } from '../services/report.service';
import { objectId, paginationQuery } from './common';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter the date in YYYY-MM-DD format');

export const rangeQuery = z.object({
  range: z.enum(RANGE_PRESETS).default('last7'),
  from: day.optional(),
  to: day.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const exportQuery = rangeQuery.extend({ type: z.enum(EXPORT_TYPES) });
export const articleStatsQuery = z.object({ ids: z.string().trim().max(2600) });

const visitorId = z.string().trim().regex(/^[A-Za-z0-9_-]{16,64}$/).optional();
const path = z.string().trim().min(1).max(300).regex(/^\/[^\s]*$/);

export const trackSchema = z.object({
  path,
  articleId: objectId.optional(),
  visitorId,
  referrer: z.string().trim().max(500).optional(),
  lang: z.enum(['hi', 'en']).optional(),
});

export const subscribeSchema = z.object({
  email: z.string().trim().toLowerCase().email('मान्य ईमेल दर्ज करें').max(200),
  name: z.string().trim().max(100).optional().default(''),
  categories: z.array(objectId).max(20).optional().default([]),
  language: z.enum(['hi', 'en']).optional().default('hi'),
  consent: z.literal(true, { message: 'कृपया ईमेल पाने की सहमति दें' }),
  source: z.string().trim().max(40).optional(),
  /** Honeypot. */
  company: z.string().max(100).optional().default(''),
});
export const confirmSchema = z.object({ token: z.string().trim().min(20).max(64) });
export const unsubscribeSchema = z.object({ u: objectId, s: z.string().trim().min(10).max(64) });

export const subscriberListQuery = paginationQuery.extend({
  status: z.enum(SUBSCRIBER_STATUSES).optional(),
  q: z.string().trim().max(100).optional(),
  category: objectId.optional(),
});

export const campaignSchema = z.object({
  subject: z.string().trim().min(3, 'Enter a subject').max(150),
  previewText: z.string().trim().max(200).optional().default(''),
  intro: z.string().trim().max(5000).optional().default(''),
  articles: z.array(objectId).max(20).optional().default([]),
  categories: z.array(objectId).max(20).optional().default([]),
});
export const updateCampaignSchema = campaignSchema.partial();
export const testEmailSchema = z.object({ to: z.string().trim().toLowerCase().email('Enter a valid email address').max(200) });
export const markReadSchema = z.object({ ids: z.array(objectId).max(200).optional() });
