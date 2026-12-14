import type { Request } from 'express';
import { Types } from 'mongoose';
import {
  AD_DEVICES,
  DIRECT_ONLY_PLACEMENTS,
  PLACEMENT_CATALOGUE,
  PLACEMENT_KEYS,
  type AdDevice,
  type AdType,
  type PlacementMode,
} from '../config/adPlacements';
import { env } from '../config/env';
import { hasStaffSession } from '../middleware/auth';
import { AdPlacementModel, AdSettingsModel, AdStatModel, AdvertisementModel } from '../models';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { privacyHash } from '../utils/privacy';
import { istDay } from './analytics.service';

/* ------------------------------------------------------------------ */
/* Placements                                                          */
/* ------------------------------------------------------------------ */

/** Creates catalogue placements that do not exist yet. Never overwrites admin changes. */
export async function ensureAdPlacements() {
  const existing = new Set((await AdPlacementModel.find().select('key').lean()).map((p) => p.key));
  const missing = PLACEMENT_CATALOGUE.filter((p) => !existing.has(p.key));
  if (!missing.length) return;
  await AdPlacementModel.insertMany(
    missing.map((p) => ({ key: p.key, name: p.name, page: p.page, location: p.location, shape: p.shape, enabled: p.enabled, rotation: p.rotation, devices: p.devices, mode: 'direct' })),
    { ordered: false },
  ).catch((err) => logger.warn(`Ad placements: ${err.message}`));
  await AdSettingsModel.updateOne({ key: 'default' }, { $setOnInsert: { key: 'default' } }, { upsert: true });
  logger.info(`Ad placements: created ${missing.length} default placement(s)`);
}

/* ------------------------------------------------------------------ */
/* Eligibility                                                         */
/* ------------------------------------------------------------------ */

const HTTP_URL = /^https?:\/\/[^\s]+$/i;
export const PUBLISHER_ID = /^pub-\d{16}$/;

type AdDoc = {
  _id: Types.ObjectId;
  type: AdType;
  campaignName: string;
  advertiser: string;
  title?: string;
  body?: string;
  ctaLabel?: string;
  destinationUrl: string;
  image?: { url?: string; width?: number; height?: number; alt?: string } | null;
  mobileImage?: { url?: string; width?: number; height?: number; alt?: string } | null;
  placements: string[];
  devices: AdDevice[];
  priority: number;
  status: string;
  startAt: Date;
  endAt?: Date | null;
  createdAt?: Date;
  isTestData?: boolean;
  isDemoData?: boolean;
  demoKey?: string;
};

/** Why a campaign would not be shown (empty = it has everything it needs). */
export function assetProblems(ad: Pick<AdDoc, 'type' | 'image' | 'title' | 'body' | 'destinationUrl'>): string[] {
  const problems: string[] = [];
  if (!ad.destinationUrl || !HTTP_URL.test(ad.destinationUrl)) problems.push('A valid destination URL (http/https) is required');
  const hasImage = Boolean(ad.image?.url && HTTP_URL.test(ad.image.url));
  if ((ad.type === 'image' || ad.type === 'banner') && !hasImage) problems.push('An image is required for image/banner ads');
  if (ad.type === 'sponsored' && !ad.title) problems.push('A headline is required for sponsored cards');
  if (ad.type === 'text' && (!ad.title || !ad.body)) problems.push('Text ads need a headline and text');
  if (ad.image?.url && !hasImage) problems.push('The image URL is invalid');
  return problems;
}

export type CampaignState = 'running' | 'scheduled' | 'expired' | 'paused' | 'incomplete';

export function campaignState(ad: Pick<AdDoc, 'status' | 'startAt' | 'endAt' | 'type' | 'image' | 'title' | 'body' | 'destinationUrl'>, now = new Date()): CampaignState {
  if (ad.endAt && new Date(ad.endAt) <= now) return 'expired';
  if (ad.status !== 'active') return 'paused';
  if (assetProblems(ad).length) return 'incomplete';
  if (new Date(ad.startAt) > now) return 'scheduled';
  return 'running';
}

/** Mongo filter for campaigns that may be served right now (asset checks are applied afterwards). */
function liveFilter(now: Date, demoVisible = true): Record<string, any> {
  return {
    status: 'active',
    startAt: { $lte: now },
    $or: [{ endAt: null }, { endAt: { $gt: now } }],
    // Dummy/QA campaigns never reach a production website.
    ...(env.isProduction ? { isTestData: { $ne: true } } : {}),
    // Demo (sample) campaigns only when switched on (and, in production, explicitly allowed).
    ...(demoVisible ? {} : { isDemoData: { $ne: true } }),
  };
}

/** Whether demo campaigns may be shown on the website right now. */
function demoAdsVisible(settings: { showDemoAds?: boolean | null }): boolean {
  return settings.showDemoAds !== false && (!env.isProduction || env.adsDemoInProduction);
}

/** Highest priority first; ties: the most recently started, then the newest campaign. */
function byPriority(a: AdDoc, b: AdDoc) {
  return b.priority - a.priority || new Date(b.startAt).getTime() - new Date(a.startAt).getTime() || new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
}

/** Weighted random pick (weight = priority) for rotating placements. */
function weightedPick(ads: AdDoc[]): AdDoc {
  const total = ads.reduce((s, a) => s + a.priority, 0);
  let r = Math.random() * total;
  for (const a of ads) {
    r -= a.priority;
    if (r <= 0) return a;
  }
  return ads[0];
}

export interface PublicAd {
  _id: string;
  type: AdType;
  advertiser: string;
  title: string;
  body: string;
  ctaLabel: string;
  image: { url: string; width?: number; height?: number; alt: string } | null;
  mobileImage: { url: string; width?: number; height?: number; alt: string } | null;
  /** Host shown to readers next to the link (transparency); the link itself goes through click tracking. */
  displayHost: string;
  clickPath: string;
  /** Sample campaign: the website adds a "DEMO AD / डेमो विज्ञापन" label. */
  isDemo: boolean;
}

function toPublicAd(ad: AdDoc, placement: string): PublicAd {
  const img = (i: AdDoc['image']) => (i?.url && HTTP_URL.test(i.url) ? { url: i.url, width: i.width, height: i.height, alt: i.alt || ad.title || ad.advertiser } : null);
  let displayHost = '';
  try {
    displayHost = new URL(ad.destinationUrl).hostname.replace(/^www\./, '');
  } catch {
    /* validated on save */
  }
  return {
    _id: String(ad._id),
    type: ad.type,
    advertiser: ad.advertiser,
    title: ad.title || '',
    body: ad.body || '',
    ctaLabel: ad.ctaLabel || '',
    image: img(ad.image),
    mobileImage: img(ad.mobileImage),
    displayHost,
    clickPath: `/api/ads/click/${ad._id}?p=${encodeURIComponent(placement)}`,
    isDemo: Boolean(ad.isDemoData),
  };
}

export interface ServedPlacement {
  key: string;
  shape: string;
  page: string;
  devices: AdDevice[];
  /** Chosen campaign per device class (the same campaign may fill both). */
  desktop: PublicAd | null;
  mobile: PublicAd | null;
  /** AdSense unit to render where no campaign was chosen for a device. */
  adsense: { slot: string; format: string } | null;
}

export interface ServePayload {
  adsense: { client: string; lazyLoad: boolean; testMode: boolean; pages: Record<'home' | 'category' | 'article' | 'other', boolean> } | null;
  placements: Record<string, ServedPlacement>;
  generatedAt: string;
}

async function getAdSettings() {
  return (await AdSettingsModel.findOne({ key: 'default' }).lean()) || { adsenseEnabled: false, publisherId: '', pages: { home: true, category: true, article: true, other: true }, lazyLoad: true, testMode: false, adsTxtExtra: '', showDemoAds: true };
}

/**
 * Everything the website needs to render ads, for every enabled placement. Placements with nothing
 * to show are left out entirely, so the website renders no wrapper and reserves no space.
 */
export async function servePayload(now = new Date()): Promise<ServePayload> {
  const settings = await getAdSettings();
  const [placements, ads] = await Promise.all([
    AdPlacementModel.find({ enabled: true }).lean(),
    AdvertisementModel.find(liveFilter(now, demoAdsVisible(settings))).lean() as unknown as Promise<AdDoc[]>,
  ]);
  const adsenseReady = Boolean(settings.adsenseEnabled && PUBLISHER_ID.test(settings.publisherId || ''));
  const valid = ads.filter((a) => assetProblems(a).length === 0);
  const out: Record<string, ServedPlacement> = {};

  for (const p of placements) {
    const mode = p.mode as PlacementMode;
    const devices = (p.devices?.length ? p.devices : [...AD_DEVICES]) as AdDevice[];
    const wantsAdsense = adsenseReady && mode !== 'direct' && !DIRECT_ONLY_PLACEMENTS.includes(p.key) && /^\d{6,20}$/.test(p.adsenseSlot || '');
    /**
     * Order of precedence: real campaigns, then the AdSense fallback (auto mode), then demo
     * campaigns. A demo ad therefore never displaces a real campaign or a configured AdSense unit,
     * and never shares a slot with AdSense.
     */
    const pick = (device: AdDevice): PublicAd | null => {
      if (mode === 'adsense' || !devices.includes(device)) return null;
      const fits = valid.filter((a) => a.placements.includes(p.key) && (a.devices?.length ? a.devices : AD_DEVICES).includes(device));
      const real = fits.filter((a) => !a.isDemoData);
      const candidates = (real.length ? real : wantsAdsense ? [] : fits).sort(byPriority);
      if (!candidates.length) return null;
      return toPublicAd(p.rotation ? weightedPick(candidates) : candidates[0], p.key);
    };
    const desktop = pick('desktop');
    const mobile = pick('mobile');
    // In "auto" mode AdSense fills only device classes without a campaign (never both in one slot).
    const adsenseNeeded = wantsAdsense && devices.some((d) => (d === 'desktop' ? !desktop : !mobile));
    if (!desktop && !mobile && !adsenseNeeded) continue;
    out[p.key] = { key: p.key, shape: p.shape, page: p.page, devices, desktop, mobile, adsense: adsenseNeeded ? { slot: p.adsenseSlot, format: p.adsenseFormat || 'auto' } : null };
  }

  return {
    adsense: adsenseReady
      ? { client: `ca-${settings.publisherId}`, lazyLoad: settings.lazyLoad !== false, testMode: Boolean(settings.testMode) && !env.isProduction, pages: { home: true, category: true, article: true, other: true, ...settings.pages } }
      : null,
    placements: out,
    generatedAt: now.toISOString(),
  };
}

/** ads.txt (IAB) for publisher verification: the AdSense line plus any extra lines from the admin. */
export async function adsTxt(): Promise<string> {
  const s = await getAdSettings();
  const lines: string[] = [];
  if (PUBLISHER_ID.test(s.publisherId || '')) lines.push(`google.com, ${s.publisherId}, DIRECT, f08c47fec0942fa0`);
  for (const l of (s.adsTxtExtra || '').split(/\r?\n/)) if (l.trim()) lines.push(l.trim());
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/* ------------------------------------------------------------------ */
/* Tracking                                                            */
/* ------------------------------------------------------------------ */

const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegrambot|preview|headless|lighthouse|pingdom|uptime|curl|wget|python-requests|axios|node-fetch|go-http-client|java\/|httpclient|scrapy|semrush|ahrefs|mj12|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot|mediapartners-google|adsbot/i;
/** Re-renders / reloads of the same slot by the same visitor within this window count once. */
const IMPRESSION_DEDUP_MS = 10_000;
/** Double clicks and quick repeat clicks count once. */
const CLICK_DEDUP_MS = 30_000;
const recent = new Map<string, number>();

function seenRecently(key: string, windowMs: number): boolean {
  const now = Date.now();
  if (recent.size > 50_000) {
    for (const [k, t] of recent) if (now - t > CLICK_DEDUP_MS) recent.delete(k);
  }
  const last = recent.get(key);
  recent.set(key, now);
  return last !== undefined && now - last < windowMs;
}

/** Anonymous, salted visitor fingerprint (never stored). Null when the hit must not be counted. */
async function countableVisitor(req: Request): Promise<string | null> {
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT_UA.test(ua)) return null;
  if (req.get('purpose') === 'prefetch' || req.get('sec-purpose')?.includes('prefetch')) return null;
  // Newsroom staff browsing the site are not advertisers' audience.
  if (await hasStaffSession(req)) return null;
  return privacyHash(`${req.ip}|${ua}`, 'ads');
}

async function bump(ad: Pick<AdDoc, '_id' | 'isDemoData'>, placement: string, field: 'impressions' | 'clicks') {
  await Promise.all([
    AdvertisementModel.updateOne({ _id: ad._id }, { $inc: { [`stats.${field}`]: 1 } }, { timestamps: false }),
    // Demo campaign statistics are flagged so they never mix with commercial figures.
    AdStatModel.updateOne({ ad: ad._id, placement, day: istDay() }, { $inc: { [field]: 1 }, ...(ad.isDemoData ? { $set: { isDemoData: true } } : {}) }, { upsert: true }),
  ]);
}

/**
 * Records one impression (sent once per page view by the website when at least half of the ad
 * has been visible for one second). Returns whether the campaign is still live so a page served
 * from cache can hide an ad that was paused or ended in the meantime.
 */
export async function recordImpression(req: Request, adId: string, placement: string): Promise<{ active: boolean; counted: boolean }> {
  if (!Types.ObjectId.isValid(adId) || !PLACEMENT_KEYS.includes(placement)) return { active: false, counted: false };
  const now = new Date();
  const ad = (await AdvertisementModel.findOne({ _id: adId, ...liveFilter(now, demoAdsVisible(await getAdSettings())) }).lean()) as AdDoc | null;
  const placementDoc = await AdPlacementModel.findOne({ key: placement, enabled: true }).select('_id').lean();
  if (!ad || !placementDoc || !ad.placements.includes(placement) || assetProblems(ad).length) return { active: false, counted: false };
  const visitor = await countableVisitor(req);
  if (!visitor || seenRecently(`i|${visitor}|${adId}|${placement}`, IMPRESSION_DEDUP_MS)) return { active: true, counted: false };
  await bump(ad, placement, 'impressions');
  return { active: true, counted: true };
}

/** Counts a click (if countable) and returns where to send the reader. */
export async function recordClick(req: Request, adId: string, placement: string): Promise<string | null> {
  if (!Types.ObjectId.isValid(adId)) return null;
  const ad = (await AdvertisementModel.findById(adId).lean()) as AdDoc | null;
  if (!ad || !HTTP_URL.test(ad.destinationUrl || '')) return null;
  const live = campaignState(ad) === 'running' && (!env.isProduction || !ad.isTestData) && (!ad.isDemoData || demoAdsVisible(await getAdSettings()));
  if (live && PLACEMENT_KEYS.includes(placement) && ad.placements.includes(placement)) {
    const visitor = await countableVisitor(req);
    if (visitor && !seenRecently(`c|${visitor}|${adId}`, CLICK_DEDUP_MS)) await bump(ad, placement, 'clicks');
  }
  // A reader who clicked an ad from a cached page still reaches the advertiser; only live campaigns are counted.
  return ad.destinationUrl;
}

/* ------------------------------------------------------------------ */
/* Admin: campaigns                                                    */
/* ------------------------------------------------------------------ */

export interface CampaignInput {
  campaignName: string;
  advertiser: string;
  type: AdType;
  image?: Record<string, unknown> | null;
  mobileImage?: Record<string, unknown> | null;
  title?: string;
  body?: string;
  ctaLabel?: string;
  destinationUrl: string;
  placements: string[];
  devices: AdDevice[];
  priority?: number;
  status?: 'active' | 'paused';
  startAt: Date;
  endAt?: Date | null;
  notes?: string;
  isTestData?: boolean;
}

function assertCampaign(input: Partial<CampaignInput>, current?: Partial<AdDoc>) {
  const merged = { ...current, ...input } as AdDoc;
  if (merged.endAt && merged.startAt && new Date(merged.endAt) <= new Date(merged.startAt)) {
    throw ApiError.badRequest('The end date must be after the start date', [{ path: 'endAt', message: 'The end date must be after the start date' }]);
  }
  const unknown = (merged.placements || []).filter((k) => !PLACEMENT_KEYS.includes(k));
  if (unknown.length) throw ApiError.badRequest(`Unknown placement: ${unknown.join(', ')}`);
  if (merged.status === 'active') {
    const problems = assetProblems(merged);
    if (problems.length) throw ApiError.badRequest(`The campaign cannot be activated: ${problems.join('; ')}`, problems.map((m) => ({ path: 'status', message: m })));
    if (!merged.placements?.length) throw ApiError.badRequest('Choose at least one placement before activating the campaign', [{ path: 'placements', message: 'Choose at least one placement' }]);
  }
}

function withState<T extends Record<string, any>>(ad: T) {
  const impressions = ad.stats?.impressions || 0;
  const clicks = ad.stats?.clicks || 0;
  return { ...ad, state: campaignState(ad as unknown as AdDoc), problems: assetProblems(ad as unknown as AdDoc), ctr: impressions ? clicks / impressions : 0 };
}

export interface CampaignListQuery {
  page: number;
  limit: number;
  q?: string;
  state?: CampaignState;
  placement?: string;
  type?: AdType;
  /** real = paying/actual campaigns only; demo = sample campaigns only. */
  kind?: 'real' | 'demo';
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function listCampaigns(query: CampaignListQuery) {
  const filter: Record<string, unknown> = {};
  if (query.q) {
    const rx = new RegExp(escapeRegex(query.q), 'i');
    filter.$or = [{ campaignName: rx }, { advertiser: rx }, { title: rx }];
  }
  if (query.placement) filter.placements = query.placement;
  if (query.type) filter.type = query.type;
  if (query.kind === 'demo') filter.isDemoData = true;
  if (query.kind === 'real') filter.isDemoData = { $ne: true };
  const now = new Date();
  // State is derived from dates + status, so it is translated into a query here.
  switch (query.state) {
    case 'expired':
      filter.endAt = { $ne: null, $lte: now };
      break;
    case 'paused':
      Object.assign(filter, { status: 'paused', $and: [{ $or: [{ endAt: null }, { endAt: { $gt: now } }] }] });
      break;
    case 'scheduled':
      Object.assign(filter, { status: 'active', startAt: { $gt: now }, $and: [{ $or: [{ endAt: null }, { endAt: { $gt: now } }] }] });
      break;
    case 'running':
    case 'incomplete':
      Object.assign(filter, { status: 'active', startAt: { $lte: now }, $and: [{ $or: [{ endAt: null }, { endAt: { $gt: now } }] }] });
      break;
  }
  const docs = await AdvertisementModel.find(filter).sort({ updatedAt: -1 }).lean();
  let rows = docs.map(withState);
  if (query.state === 'running' || query.state === 'incomplete') rows = rows.filter((r) => r.state === query.state);
  const total = rows.length;
  return { items: rows.slice((query.page - 1) * query.limit, query.page * query.limit), total };
}

export async function getCampaign(id: string) {
  const ad = await AdvertisementModel.findById(id).populate('createdBy updatedBy', 'name').lean();
  if (!ad) throw ApiError.notFound('Advertisement not found');
  return withState(ad);
}

export async function createCampaign(input: CampaignInput, userId: string) {
  assertCampaign(input);
  const ad = await AdvertisementModel.create({ ...input, createdBy: userId, updatedBy: userId });
  return withState(ad.toJSON());
}

export async function updateCampaign(id: string, input: Partial<CampaignInput>, userId: string) {
  const ad = await AdvertisementModel.findById(id);
  if (!ad) throw ApiError.notFound('Advertisement not found');
  assertCampaign(input, ad.toObject() as unknown as AdDoc);
  ad.set({ ...input, updatedBy: userId });
  await ad.save();
  return withState(ad.toJSON());
}

export async function setCampaignStatus(id: string, status: 'active' | 'paused', userId: string) {
  return updateCampaign(id, { status }, userId);
}

export async function deleteCampaign(id: string) {
  const ad = await AdvertisementModel.findByIdAndDelete(id).lean();
  if (!ad) throw ApiError.notFound('Advertisement not found');
  // Daily stats are kept so past reports stay complete (shown as "deleted campaign").
  return ad;
}

/* ------------------------------------------------------------------ */
/* Admin: placements and settings                                      */
/* ------------------------------------------------------------------ */

export async function listPlacements() {
  const now = new Date();
  const [placements, ads, settings] = await Promise.all([
    AdPlacementModel.find().lean(),
    AdvertisementModel.find({ placements: { $exists: true, $ne: [] } }).select('campaignName advertiser placements status startAt endAt priority type image title body destinationUrl devices isTestData isDemoData').lean(),
    getAdSettings(),
  ]);
  const demoVisible = demoAdsVisible(settings);
  const order = new Map(PLACEMENT_KEYS.map((k, i) => [k, i]));
  return placements
    .sort((a, b) => (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99))
    .map((p) => {
      const assigned = ads
        .filter((a) => a.placements.includes(p.key))
        .map((a) => ({ _id: String(a._id), campaignName: a.campaignName, advertiser: a.advertiser, priority: a.priority, devices: a.devices, state: campaignState(a as unknown as AdDoc, now), isTestData: a.isTestData, isDemoData: Boolean(a.isDemoData) }))
        .sort((a, b) => b.priority - a.priority);
      // What the website can actually show: real campaigns win; demo ones only fill otherwise-empty slots.
      const runningAll = assigned.filter((a) => a.state === 'running' && (!a.isDemoData || demoVisible));
      const runningReal = runningAll.filter((a) => !a.isDemoData);
      const running = runningReal.length ? runningReal : runningAll;
      return {
        ...p,
        assigned,
        runningCount: running.length,
        /** Exclusive placement with several running campaigns: only the highest priority is shown. */
        conflict: !p.rotation && running.length > 1,
        showing: p.rotation ? running.map((a) => a.campaignName) : running.slice(0, 1).map((a) => a.campaignName),
      };
    });
}

export async function updatePlacement(key: string, input: Partial<{ enabled: boolean; mode: PlacementMode; rotation: boolean; devices: AdDevice[]; adsenseSlot: string; adsenseFormat: string }>) {
  if (DIRECT_ONLY_PLACEMENTS.includes(key) && input.mode && input.mode !== 'direct') {
    throw ApiError.badRequest('This placement shows sponsored campaigns only (no AdSense sticky units)');
  }
  const p = await AdPlacementModel.findOneAndUpdate({ key }, { $set: input }, { new: true }).lean();
  if (!p) throw ApiError.notFound('Placement not found');
  return p;
}

/** Adds or removes a placement from a campaign (the "assign campaign" action on the placements screen). */
export async function assignPlacement(key: string, adId: string, assign: boolean, userId: string) {
  if (!PLACEMENT_KEYS.includes(key)) throw ApiError.notFound('Placement not found');
  const ad = await AdvertisementModel.findById(adId);
  if (!ad) throw ApiError.notFound('Advertisement not found');
  const set = new Set(ad.placements);
  if (assign) set.add(key);
  else set.delete(key);
  ad.placements = [...set];
  if (ad.status === 'active' && !ad.placements.length) ad.status = 'paused';
  ad.updatedBy = new Types.ObjectId(userId);
  await ad.save();
  return withState(ad.toJSON());
}

export async function getSettingsForAdmin() {
  const s = await getAdSettings();
  const placementsWithSlot = await AdPlacementModel.countDocuments({ adsenseSlot: { $ne: '' }, mode: { $ne: 'direct' }, enabled: true });
  const configured = PUBLISHER_ID.test(s.publisherId || '');
  return {
    ...s,
    status: !s.adsenseEnabled ? 'disabled' : !configured ? 'missing_publisher_id' : placementsWithSlot === 0 ? 'no_slots' : 'configured',
    placementsWithSlot,
    isProduction: env.isProduction,
    /** Whether demo campaigns are currently shown on the website (setting + production guard). */
    demoAdsVisible: demoAdsVisible(s),
    demoAllowedInProduction: env.adsDemoInProduction,
  };
}

export async function updateAdSettings(input: Record<string, unknown>, userId: string) {
  if (input.adsenseEnabled && !PUBLISHER_ID.test(String(input.publisherId ?? (await getAdSettings()).publisherId ?? ''))) {
    throw ApiError.badRequest('Enter a valid publisher ID (pub- followed by 16 digits) before enabling AdSense', [{ path: 'publisherId', message: 'Format: pub-1234567890123456' }]);
  }
  await AdSettingsModel.updateOne({ key: 'default' }, { $set: { ...input, updatedBy: userId } }, { upsert: true });
  return getSettingsForAdmin();
}

/* ------------------------------------------------------------------ */
/* Admin: overview and reports                                         */
/* ------------------------------------------------------------------ */

function lastDays(n: number): string[] {
  const days: string[] = [];
  for (let i = n - 1; i >= 0; i--) days.push(istDay(new Date(Date.now() - i * 86_400_000)));
  return days;
}

export async function overview() {
  const now = new Date();
  const ads = await AdvertisementModel.find().lean();
  const counts = { total: 0, running: 0, scheduled: 0, expired: 0, paused: 0, incomplete: 0 };
  const demo = { total: 0, running: 0, impressions: 0, clicks: 0, ctr: 0 };
  let impressions = 0;
  let clicks = 0;
  for (const a of ads) {
    const state = campaignState(a as unknown as AdDoc, now);
    if (a.isDemoData) {
      // Demo campaigns are reported separately and never added to commercial totals.
      demo.total += 1;
      if (state === 'running') demo.running += 1;
      demo.impressions += a.stats?.impressions || 0;
      demo.clicks += a.stats?.clicks || 0;
      continue;
    }
    counts.total += 1;
    counts[state] += 1;
    impressions += a.stats?.impressions || 0;
    clicks += a.stats?.clicks || 0;
  }
  demo.ctr = demo.impressions ? demo.clicks / demo.impressions : 0;
  const days = lastDays(30);
  const daily = await AdStatModel.aggregate([
    { $match: { day: { $gte: days[0] } } },
    { $group: { _id: { day: '$day', demo: { $eq: ['$isDemoData', true] } }, impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' } } },
  ]);
  const cell = (day: string, isDemo: boolean) => daily.find((d) => d._id.day === day && d._id.demo === isDemo) || { impressions: 0, clicks: 0 };
  const top = ads
    .map((a) => ({ _id: String(a._id), campaignName: a.campaignName, advertiser: a.advertiser, isTestData: Boolean(a.isTestData), isDemoData: Boolean(a.isDemoData), state: campaignState(a as unknown as AdDoc, now), impressions: a.stats?.impressions || 0, clicks: a.stats?.clicks || 0 }))
    .map((a) => ({ ...a, ctr: a.impressions ? a.clicks / a.impressions : 0 }))
    .sort((a, b) => Number(a.isDemoData) - Number(b.isDemoData) || b.impressions - a.impressions || b.clicks - a.clicks)
    .slice(0, 10);
  const settings = await getSettingsForAdmin();
  const placements = await AdPlacementModel.countDocuments({ enabled: true });
  return {
    /** Real (non-demo) campaigns only. */
    counts,
    impressions,
    clicks,
    ctr: impressions ? clicks / impressions : 0,
    daily: days.map((day) => {
      const r = cell(day, false);
      const d = cell(day, true);
      return { day, impressions: r.impressions, clicks: r.clicks, demoImpressions: d.impressions, demoClicks: d.clicks };
    }),
    demo: { ...demo, visibleOnWebsite: settings.demoAdsVisible },
    top,
    adsense: { status: settings.status, enabled: settings.adsenseEnabled },
    enabledPlacements: placements,
  };
}

export async function report(from: string, to: string, adId?: string, kind: 'all' | 'real' | 'demo' = 'all') {
  const match: Record<string, unknown> = { day: { $gte: from, $lte: to } };
  if (adId) match.ad = new Types.ObjectId(adId);
  if (kind === 'demo') match.isDemoData = true;
  if (kind === 'real') match.isDemoData = { $ne: true };
  const [byDay, byCampaign, byPlacement, split] = await Promise.all([
    AdStatModel.aggregate([{ $match: match }, { $group: { _id: '$day', impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' } } }, { $sort: { _id: 1 } }]),
    AdStatModel.aggregate([
      { $match: match },
      { $group: { _id: '$ad', impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' }, demo: { $max: { $eq: ['$isDemoData', true] } } } },
      { $lookup: { from: 'advertisements', localField: '_id', foreignField: '_id', as: 'ad' } },
      { $project: { impressions: 1, clicks: 1, demo: 1, campaignName: { $ifNull: [{ $first: '$ad.campaignName' }, '(deleted campaign)'] }, advertiser: { $ifNull: [{ $first: '$ad.advertiser' }, ''] } } },
      { $sort: { impressions: -1 } },
    ]),
    AdStatModel.aggregate([{ $match: match }, { $group: { _id: '$placement', impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' } } }, { $sort: { impressions: -1 } }]),
    AdStatModel.aggregate([{ $match: match }, { $group: { _id: { $eq: ['$isDemoData', true] }, impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' } } }]),
  ]);
  const names = new Map(PLACEMENT_CATALOGUE.map((p) => [p.key, p.name]));
  const ctr = (r: { impressions: number; clicks: number }) => (r.impressions ? r.clicks / r.impressions : 0);
  // Every day of the range appears in the daily series, also days without traffic.
  const days: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`) && days.length < 400; d = new Date(d.getTime() + 86_400_000)) days.push(d.toISOString().slice(0, 10));
  const dayMap = new Map(byDay.map((d) => [d._id, d]));
  const totals = byDay.reduce((s, d) => ({ impressions: s.impressions + d.impressions, clicks: s.clicks + d.clicks }), { impressions: 0, clicks: 0 });
  const part = (isDemo: boolean) => {
    const r = split.find((x) => x._id === isDemo) || { impressions: 0, clicks: 0 };
    return { impressions: r.impressions, clicks: r.clicks, ctr: ctr(r) };
  };
  return {
    from,
    to,
    kind,
    totals: { ...totals, ctr: ctr(totals) },
    /** Commercial (real) vs demo figures inside the selected range. */
    split: { real: part(false), demo: part(true) },
    daily: days.map((day) => {
      const d = dayMap.get(day) || { impressions: 0, clicks: 0 };
      return { day, impressions: d.impressions, clicks: d.clicks, ctr: ctr(d) };
    }),
    campaigns: byCampaign.map((c) => ({ _id: String(c._id), campaignName: c.campaignName, advertiser: c.advertiser, isDemo: Boolean(c.demo), impressions: c.impressions, clicks: c.clicks, ctr: ctr(c) })),
    placements: byPlacement.map((p) => ({ key: p._id, name: names.get(p._id) || p._id, impressions: p.impressions, clicks: p.clicks, ctr: ctr(p) })),
  };
}

function csvCell(value: unknown): string {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportCsv(r: Awaited<ReturnType<typeof report>>): string {
  const pct = (v: number) => (v * 100).toFixed(2);
  const lines = [
    ['Section', 'Name', 'Advertiser', 'Impressions', 'Clicks', 'CTR %'],
    ...r.daily.map((d) => ['Day', d.day, '', d.impressions, d.clicks, pct(d.ctr)]),
    ...r.campaigns.map((c) => [c.isDemo ? 'Campaign (DEMO)' : 'Campaign', c.campaignName, c.advertiser, c.impressions, c.clicks, pct(c.ctr)]),
    ...r.placements.map((p) => ['Placement', p.name, '', p.impressions, p.clicks, pct(p.ctr)]),
    ['Total', `${r.from} – ${r.to}`, '', r.totals.impressions, r.totals.clicks, pct(r.totals.ctr)],
    ['Total real campaigns', '', '', r.split.real.impressions, r.split.real.clicks, pct(r.split.real.ctr)],
    ['Total DEMO campaigns (not commercial)', '', '', r.split.demo.impressions, r.split.demo.clicks, pct(r.split.demo.ctr)],
  ];
  return `﻿${lines.map((l) => l.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** Media library safety: is an uploaded image used by a campaign? */
export async function adsUsingImage(publicId: string): Promise<number> {
  return AdvertisementModel.countDocuments({ $or: [{ 'image.publicId': publicId }, { 'mobileImage.publicId': publicId }] });
}

/* ------------------------------------------------------------------ */
/* Demo landing page                                                   */
/* ------------------------------------------------------------------ */

/** Public content for the built-in demo landing page. Only demo campaigns are ever returned. */
export async function demoLanding(key: string) {
  const ad = await AdvertisementModel.findOne({ demoKey: key, isDemoData: true }).lean();
  if (!ad) throw ApiError.notFound('Demo advertisement not found');
  const img = ad.demoLanding?.image?.url ? ad.demoLanding.image : ad.image;
  return {
    advertiser: ad.advertiser,
    title: ad.title || '',
    body: ad.body || '',
    ctaLabel: ad.ctaLabel || '',
    text: ad.demoLanding?.text || '',
    titleEn: ad.demoLanding?.titleEn || '',
    bodyEn: ad.demoLanding?.bodyEn || '',
    textEn: ad.demoLanding?.textEn || '',
    image: img?.url ? { url: img.url, width: img.width, height: img.height, alt: img.alt || ad.advertiser } : null,
  };
}
