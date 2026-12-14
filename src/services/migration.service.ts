import mongoose from 'mongoose';
import { ArticleModel, WebsiteSettingsModel } from '../models';
import { logger } from '../utils/logger';
import { recoverInterruptedCampaigns } from './newsletter.service';
import { ensureAdPlacements } from './ads.service';
import { ensureRbacBootstrap } from './rbac.service';

/**
 * Idempotent startup tasks that bring data created by earlier versions in line with
 * the current model. Safe to run on every boot and on several instances at once.
 */
export async function runStartupMigrations() {
  // Wait for index builds (instant when they already exist) so search and unique checks work from the
  // first request. A failed build is logged, not fatal: the API still serves everything else.
  await Promise.all(
    Object.values(mongoose.models).map((m) => m.init().catch((err: Error) => logger.error(`Index build failed for ${m.modelName}: ${err.message}`))),
  );

  await ensureRbacBootstrap();
  await ensureAdPlacements();

  // v1 had no approval step: articles that were already scheduled or published count as approved
  // (otherwise the scheduler would refuse to publish pending v1 schedules).
  const approved = await ArticleModel.updateMany(
    { status: { $in: ['scheduled', 'published'] }, 'workflow.adminApprovedAt': { $exists: false } },
    [{ $set: { 'workflow.adminApprovedAt': { $ifNull: ['$publishedAt', '$updatedAt'] }, 'workflow.adminApprovedBy': '$updatedBy' } }],
    { timestamps: false, updatePipeline: true },
  );
  if (approved.modifiedCount) logger.info(`Migration: marked ${approved.modifiedCount} existing scheduled/published article(s) as approved`);

  // English block for articles created before translations existed.
  const en = await ArticleModel.updateMany({ en: { $exists: false } }, { $set: { en: { status: 'none' } } }, { timestamps: false });
  if (en.modifiedCount) logger.info(`Migration: added empty English block to ${en.modifiedCount} article(s)`);

  await migrateBranding();

  await recoverInterruptedCampaigns();
}

/** Brand name KHAREELAAL (Hindi wordmark: खबरीलाल). Earlier versions used other English spellings. */
export const BRAND_NAME = 'KHAREELAAL';
const LEGACY_BRAND = /desi[\s_-]*lalkar|देसी\s*ललकार|^khabreelal$/i;

/**
 * Replaces only the old default brand values in the settings document. A name an admin typed in
 * themselves is left alone; nothing else in the document is touched.
 */
export async function migrateBranding() {
  const settings = await WebsiteSettingsModel.findOne().lean<Record<string, any>>();
  if (!settings) return;
  const set: Record<string, string> = {};
  if (typeof settings.siteNameEnglish === 'string' && LEGACY_BRAND.test(settings.siteNameEnglish.trim())) set.siteNameEnglish = BRAND_NAME;
  if (typeof settings.siteName === 'string' && /desi[\s_-]*lalkar|देसी\s*ललकार/i.test(settings.siteName)) set.siteName = 'खबरीलाल';
  for (const key of ['titleTemplate', 'defaultTitle', 'defaultTitleEnglish', 'defaultDescription', 'defaultDescriptionEnglish']) {
    const value = settings.seo?.[key];
    if (typeof value === 'string' && /desi[\s_-]*lalkar/i.test(value)) set[`seo.${key}`] = value.replace(/desi[\s_-]*lalkar/gi, BRAND_NAME);
  }
  for (const key of ['description', 'descriptionEnglish', 'tagline', 'taglineEnglish']) {
    const value = settings[key];
    if (typeof value === 'string' && /desi[\s_-]*lalkar/i.test(value)) set[key] = value.replace(/desi[\s_-]*lalkar/gi, BRAND_NAME);
  }
  if (!Object.keys(set).length) return;
  await WebsiteSettingsModel.updateOne({ _id: settings._id }, { $set: set });
  logger.info(`Migration: updated brand name in website settings (${Object.keys(set).join(', ')})`);
}
