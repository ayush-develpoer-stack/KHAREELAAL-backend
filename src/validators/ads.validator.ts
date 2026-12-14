import { z } from 'zod';
import { AD_DEVICES, AD_STATUSES, AD_TYPES, PLACEMENT_KEYS, PLACEMENT_MODES } from '../config/adPlacements';
import { booleanish, objectId, optionalTrimmed, paginationQuery } from './common';

/** Destination and image URLs: absolute http(s) only (no javascript:, data:, relative or protocol-relative). */
const absoluteUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || u.protocol === 'http:') && Boolean(u.hostname) && !/\s/.test(v);
    } catch {
      return false;
    }
  }, 'Enter a full URL starting with https:// (or http://)');

const adImage = z
  .object({
    url: absoluteUrl,
    publicId: optionalTrimmed(300),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    alt: optionalTrimmed(300),
  })
  .nullable();

/** "2026-12-31T10:00" (IST, from the date picker) or a full ISO timestamp. */
const dateInput = z
  .string()
  .trim()
  .min(1)
  .transform((v, ctx) => {
    const d = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? new Date(`${v}:00+05:30`) : /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00+05:30`) : new Date(v);
    if (Number.isNaN(d.getTime())) {
      ctx.addIssue({ code: 'custom', message: 'Invalid date' });
      return z.NEVER;
    }
    return d;
  });

const campaignFields = {
  campaignName: z.string().trim().min(2, 'Enter a campaign name').max(150),
  advertiser: z.string().trim().min(2, 'Enter the advertiser name').max(150),
  type: z.enum(AD_TYPES),
  image: adImage.optional(),
  mobileImage: adImage.optional(),
  title: optionalTrimmed(150),
  body: optionalTrimmed(300),
  ctaLabel: optionalTrimmed(40),
  destinationUrl: absoluteUrl,
  placements: z.array(z.enum(PLACEMENT_KEYS as [string, ...string[]])).max(PLACEMENT_KEYS.length).default([]),
  devices: z.array(z.enum(AD_DEVICES)).min(1, 'Choose at least one device').default(['desktop', 'mobile']),
  priority: z.number().int().min(1).max(100).default(50),
  status: z.enum(AD_STATUSES).default('paused'),
  startAt: dateInput,
  endAt: dateInput.nullable().optional(),
  notes: optionalTrimmed(1000),
  /** QA/dummy campaigns: never served when NODE_ENV=production. */
  isTestData: z.boolean().optional(),
  /** Sample campaign (labelled DEMO AD, excluded from commercial totals). */
  isDemoData: z.boolean().optional(),
};

export const createCampaignSchema = z.object(campaignFields);
/**
 * Updates are partial and must not inherit the create defaults: in zod 4 `.partial()` still
 * applies `.default()`, which would silently reset placements/devices/priority/status.
 */
export const updateCampaignSchema = z
  .object({
    ...campaignFields,
    placements: z.array(z.enum(PLACEMENT_KEYS as [string, ...string[]])).max(PLACEMENT_KEYS.length),
    devices: z.array(z.enum(AD_DEVICES)).min(1, 'Choose at least one device'),
    priority: z.number().int().min(1).max(100),
    status: z.enum(AD_STATUSES),
  })
  .partial();

export const campaignListQuery = paginationQuery.extend({
  q: z.string().trim().max(100).optional(),
  state: z.enum(['running', 'scheduled', 'expired', 'paused', 'incomplete']).optional(),
  placement: z.enum(PLACEMENT_KEYS as [string, ...string[]]).optional(),
  type: z.enum(AD_TYPES).optional(),
  kind: z.enum(['real', 'demo']).optional(),
});

export const placementParams = z.object({ key: z.enum(PLACEMENT_KEYS as [string, ...string[]]) });

export const updatePlacementSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(PLACEMENT_MODES),
    rotation: z.boolean(),
    devices: z.array(z.enum(AD_DEVICES)).min(1, 'Choose at least one device'),
    adsenseSlot: z
      .string()
      .trim()
      .regex(/^(\d{6,20})?$/, 'The AdSense slot ID is a number (data-ad-slot)'),
    adsenseFormat: z.enum(['auto', 'horizontal', 'rectangle', 'vertical', 'fluid']),
  })
  .partial();

export const assignSchema = z.object({ adId: objectId, assign: z.boolean() });

export const adSettingsSchema = z
  .object({
    adsenseEnabled: z.boolean(),
    publisherId: z
      .string()
      .trim()
      .transform((v) => v.replace(/^ca-/, ''))
      .refine((v) => v === '' || /^pub-\d{16}$/.test(v), 'Format: pub-1234567890123456'),
    pages: z.object({ home: z.boolean(), category: z.boolean(), article: z.boolean(), other: z.boolean() }).partial(),
    lazyLoad: z.boolean(),
    testMode: z.boolean(),
    showDemoAds: z.boolean(),
    adsTxtExtra: z
      .string()
      .trim()
      .max(5000)
      .refine((v) => v.split(/\r?\n/).every((l) => !l.trim() || /^[\w.-]+\s*,\s*[\w.-]+\s*,\s*(DIRECT|RESELLER)(\s*,\s*[\w.-]+)?$/i.test(l.trim()) || l.trim().startsWith('#')), 'Each ads.txt line: domain, account ID, DIRECT|RESELLER[, certification ID]'),
  })
  .partial();

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date format: YYYY-MM-DD');
export const reportQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  ad: objectId.optional(),
  format: z.enum(['json', 'csv']).optional(),
  kind: z.enum(['all', 'real', 'demo']).optional(),
});

export const impressionSchema = z.object({
  ad: objectId,
  placement: z.string().trim().max(60),
});

export const clickQuery = z.object({ p: z.string().trim().max(60).optional().default('') });

export { booleanish };

export const demoKeyParams = z.object({ key: z.string().regex(/^[a-z0-9-]{2,80}$/, 'Invalid demo key') });
