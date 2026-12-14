import { Schema, model, type InferSchemaType } from 'mongoose';
import { AD_DEVICES, AD_PAGES, AD_STATUSES, AD_TYPES, PLACEMENT_MODES, PLACEMENT_SHAPES } from '../config/adPlacements';
import { DEMO_DATA_FIELD, imageSubSchema, stripVersion, TEST_DATA_FIELD } from './shared';

/**
 * Direct / sponsored advertisement (one campaign creative). Shown only while status is "active"
 * and the current time is inside [startAt, endAt). Every rendered campaign carries a
 * "Sponsored / विज्ञापन" label on the website.
 */
const advertisementSchema = new Schema(
  {
    campaignName: { type: String, required: true, trim: true, maxlength: 150 },
    advertiser: { type: String, required: true, trim: true, maxlength: 150 },
    type: { type: String, enum: AD_TYPES, required: true },
    /** Image / banner creative (desktop and default). */
    image: { type: imageSubSchema, default: undefined },
    /** Optional narrower creative for phones. */
    mobileImage: { type: imageSubSchema, default: undefined },
    /** Sponsored card / text ad copy (also used as image alt text). */
    title: { type: String, trim: true, maxlength: 150, default: '' },
    body: { type: String, trim: true, maxlength: 300, default: '' },
    ctaLabel: { type: String, trim: true, maxlength: 40, default: '' },
    destinationUrl: { type: String, required: true, trim: true, maxlength: 2048 },
    placements: { type: [String], default: [], index: true },
    devices: { type: [String], enum: AD_DEVICES, default: ['desktop', 'mobile'] },
    priority: { type: Number, min: 1, max: 100, default: 50 },
    status: { type: String, enum: AD_STATUSES, default: 'paused', index: true },
    startAt: { type: Date, required: true },
    endAt: { type: Date, default: null },
    notes: { type: String, trim: true, maxlength: 1000, default: '' },
    /** Running totals (the daily breakdown is in AdStat). */
    stats: {
      impressions: { type: Number, default: 0 },
      clicks: { type: Number, default: 0 },
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    isTestData: TEST_DATA_FIELD,
    /**
     * Sample campaign for previewing the website (not a paying advertiser). Labelled "DEMO AD" on the
     * website, kept out of commercial totals, and hidden in production unless ADS_DEMO_IN_PRODUCTION=true.
     */
    isDemoData: DEMO_DATA_FIELD,
    /** Stable key of a campaign created by `npm run seed:demo-ads` (idempotent seeding / precise cleanup). */
    demoKey: { type: String, trim: true, maxlength: 80 },
    /** Content for the built-in demo landing page (/[lang]/demo-ad/[demoKey]); demo campaigns only. */
    demoLanding: {
      type: new Schema(
        {
          image: { type: imageSubSchema, default: undefined },
          text: { type: String, trim: true, maxlength: 1000, default: '' },
          /** English copy for /en/demo-ad/<key>; the Hindi fields above are the fallback. */
          titleEn: { type: String, trim: true, maxlength: 150, default: '' },
          bodyEn: { type: String, trim: true, maxlength: 300, default: '' },
          textEn: { type: String, trim: true, maxlength: 1000, default: '' },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);
advertisementSchema.index({ status: 1, startAt: 1, endAt: 1 });
advertisementSchema.index({ demoKey: 1 }, { unique: true, partialFilterExpression: { demoKey: { $type: 'string' } } });

export type Advertisement = InferSchemaType<typeof advertisementSchema>;
export const AdvertisementModel = model('Advertisement', advertisementSchema);

/** Admin-controlled state of one website placement (catalogue: config/adPlacements.ts). */
const adPlacementSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, maxlength: 60 },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    page: { type: String, enum: AD_PAGES, required: true },
    location: { type: String, trim: true, maxlength: 200, default: '' },
    shape: { type: String, enum: PLACEMENT_SHAPES, required: true },
    enabled: { type: Boolean, default: true },
    mode: { type: String, enum: PLACEMENT_MODES, default: 'direct' },
    rotation: { type: Boolean, default: false },
    devices: { type: [String], enum: AD_DEVICES, default: ['desktop', 'mobile'] },
    /** AdSense ad unit slot id (digits) used when mode is adsense/auto. */
    adsenseSlot: { type: String, trim: true, maxlength: 20, default: '' },
    adsenseFormat: { type: String, enum: ['auto', 'horizontal', 'rectangle', 'vertical', 'fluid'], default: 'auto' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

export type AdPlacement = InferSchemaType<typeof adPlacementSchema>;
export const AdPlacementModel = model('AdPlacement', adPlacementSchema);

/** Google AdSense configuration (single document). The publisher ID is public by nature (it is in every ad tag). */
const adSettingsSchema = new Schema(
  {
    key: { type: String, default: 'default', unique: true },
    adsenseEnabled: { type: Boolean, default: false },
    /** "pub-" followed by 16 digits. The browser tag uses "ca-pub-…". */
    publisherId: { type: String, trim: true, maxlength: 30, default: '' },
    /** Page types where AdSense may be served. */
    pages: {
      home: { type: Boolean, default: true },
      category: { type: Boolean, default: true },
      article: { type: Boolean, default: true },
      other: { type: Boolean, default: true },
    },
    /** Load below-the-fold AdSense units only when they approach the viewport. */
    lazyLoad: { type: Boolean, default: true },
    /** Google's data-adtest="on" (development/testing only; ignored in production). */
    testMode: { type: Boolean, default: false },
    /** Extra ads.txt lines for other ad networks / resellers. */
    adsTxtExtra: { type: String, trim: true, maxlength: 5000, default: '' },
    /** Show demo (sample) campaigns on the website. Ignored in production unless ADS_DEMO_IN_PRODUCTION=true. */
    showDemoAds: { type: Boolean, default: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

export const AdSettingsModel = model('AdSettings', adSettingsSchema);

/** Daily counters per campaign and placement (IST day). No personal data. */
const adStatSchema = new Schema(
  {
    ad: { type: Schema.Types.ObjectId, ref: 'Advertisement', required: true },
    placement: { type: String, required: true, maxlength: 60 },
    day: { type: String, required: true, maxlength: 10 },
    impressions: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
    /** Counted for a demo campaign: excluded from commercial totals. */
    isDemoData: DEMO_DATA_FIELD,
  },
  { toJSON: { transform: stripVersion } },
);
adStatSchema.index({ ad: 1, placement: 1, day: 1 }, { unique: true });
adStatSchema.index({ day: 1 });

export const AdStatModel = model('AdStat', adStatSchema);
