import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD } from './shared';

/**
 * A news source the automation worker may read (RSS/Atom feed or an authorised JSON API).
 *
 * `rightsMode` decides what the system may do with what it collects:
 *   - metadata_only       headline/link discovery only. No AI draft from this source alone.
 *   - licensed            a licence/agreement covers using the content (record it in licenseReference).
 *   - official_public     original public information (government press releases, PIB, etc.).
 *   - permission_pending  collected for the newsroom to see; nothing is generated from it.
 *
 * A public RSS feed is NOT treated as a republication licence: new sources default to metadata_only.
 */
export const SOURCE_TYPES = ['rss', 'atom', 'json_api'] as const;
export const SOURCE_RIGHTS = ['metadata_only', 'licensed', 'official_public', 'permission_pending'] as const;
export const SOURCE_TRUST = ['official', 'high', 'medium', 'low'] as const;
/** Editorial beats used for category-wise collection, filtering and category-based automation. */
export const NEWS_TOPICS = [
  'national',
  'international',
  'state',
  'city',
  'politics',
  'business',
  'technology',
  'sports',
  'education',
  'entertainment',
  'health',
  'crime',
  'government_schemes',
  'breaking',
] as const;
export type NewsTopic = (typeof NEWS_TOPICS)[number];
/** Geographic scope of a source (helps state/city categorisation). */
export const SOURCE_SCOPES = ['local', 'state', 'national', 'international'] as const;
/** Rights modes whose collected text may be used as the factual basis of an AI draft. */
export const GENERATION_RIGHTS: readonly SourceRights[] = ['licensed', 'official_public'];

export type SourceType = (typeof SOURCE_TYPES)[number];
export type SourceRights = (typeof SOURCE_RIGHTS)[number];
export type SourceTrust = (typeof SOURCE_TRUST)[number];

const apiConfigSchema = new Schema(
  {
    /** Name of the backend environment variable that holds the API key (never the key itself). */
    apiKeyEnvVar: { type: String, trim: true, maxlength: 80, default: '' },
    /** How the key is sent: as a header (name below) or a query parameter. */
    apiKeyIn: { type: String, enum: ['header', 'query', 'none'], default: 'none' },
    apiKeyName: { type: String, trim: true, maxlength: 60, default: '' },
    /** Dotted path to the array of items in the JSON response, e.g. "articles" or "data.items". */
    itemsPath: { type: String, trim: true, maxlength: 120, default: 'articles' },
    /** Field names inside each item. */
    titleField: { type: String, trim: true, maxlength: 60, default: 'title' },
    urlField: { type: String, trim: true, maxlength: 60, default: 'url' },
    descriptionField: { type: String, trim: true, maxlength: 60, default: 'description' },
    publishedField: { type: String, trim: true, maxlength: 60, default: 'publishedAt' },
  },
  { _id: false },
);

const newsSourceSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    type: { type: String, enum: SOURCE_TYPES, default: 'rss' },
    feedUrl: { type: String, required: true, trim: true, maxlength: 2048 },
    homepageUrl: { type: String, trim: true, maxlength: 2048, default: '' },
    apiConfig: { type: apiConfigSchema, default: () => ({}) },
    language: { type: String, enum: ['hi', 'en'], default: 'hi' },
    /** Existing category used when the AI cannot pick a better one. */
    defaultCategory: { type: Schema.Types.ObjectId, ref: 'Category' },
    /** Beats this source mainly covers; added to every story it collects (in addition to keyword detection). */
    topics: { type: [String], enum: NEWS_TOPICS, default: [] },
    scope: { type: String, enum: SOURCE_SCOPES, default: 'national' },
    /** Region the source covers (state or city name), used when a story names no place. */
    region: { type: String, trim: true, maxlength: 80, default: '' },
    /** 1 (lowest) – 10 (highest). Higher-priority stories are processed first. */
    priority: { type: Number, min: 1, max: 10, default: 5 },
    trustLevel: { type: String, enum: SOURCE_TRUST, default: 'medium' },
    rightsMode: { type: String, enum: SOURCE_RIGHTS, default: 'metadata_only' },
    rightsNotes: { type: String, trim: true, maxlength: 2000, default: '' },
    /** Contract / licence / permission reference for licensed sources. */
    licenseReference: { type: String, trim: true, maxlength: 300, default: '' },
    /** Shown to readers as the attribution name (defaults to `name`). */
    attributionName: { type: String, trim: true, maxlength: 120, default: '' },
    enabled: { type: Boolean, default: false, index: true },

    // Fetch state (written by the worker)
    nextFetchAt: { type: Date },
    lastFetchAt: { type: Date },
    lastSuccessAt: { type: Date },
    lastError: { type: String, default: '' },
    /** Machine code of the last failure (ACCESS_DENIED, NOT_FOUND, RATE_LIMITED, EMPTY_RESPONSE, …). */
    lastErrorCode: { type: String, default: '' },
    lastHttpStatus: { type: Number },
    consecutiveFailures: { type: Number, default: 0 },
    /** Set by the worker after many failures in a row: fetched only every few hours until it works again (no repeated alerts). */
    autoPausedAt: { type: Date },
    autoPausedReason: { type: String, default: '' },
    /** The publisher's own images may be reused (US public domain / government material with acknowledgement). Set from the catalog. */
    imagesReusable: { type: Boolean, default: false },
    imageLicense: { type: String, enum: ['', 'public_domain', 'government'], default: '' },
    /** Credit line printed under a reused image, e.g. "NASA (public domain)". */
    imageCredit: { type: String, trim: true, maxlength: 200, default: '' },
    /** Result of the last admin "Test" of this saved source (diagnostic only; does not change the fetch schedule). */
    lastTest: {
      type: new Schema(
        {
          at: { type: Date },
          ok: { type: Boolean },
          code: { type: String, default: '' },
          message: { type: String, default: '' },
          httpStatus: { type: Number },
          contentType: { type: String, default: '' },
          format: { type: String, default: '' },
          validFeed: { type: Boolean, default: false },
          empty: { type: Boolean, default: false },
          itemsFound: { type: Number, default: 0 },
          rightsValid: { type: Boolean, default: false },
          generationAllowed: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: undefined,
    },
    etag: { type: String, default: '' },
    lastModified: { type: String, default: '' },
    lockedBy: { type: String },
    lockedAt: { type: Date },
    totalItems: { type: Number, default: 0 },

    /* --- Official source catalog (services/newsAutomation/sourceCatalog.ts) --- */
    /** Stable key of the catalog entry this source came from (absent on sources added by hand). */
    catalogKey: { type: String, trim: true, maxlength: 80 },
    /**
     * True while the system may switch this catalog source on/off by itself (after a passing / failing server-side
     * verification). Any manual enable/disable by an admin sets it to false: from then on only the admin decides.
     */
    autoManaged: { type: Boolean, default: false },
    /** Last scheduled verification of a catalog source from this server. */
    lastVerifiedAt: { type: Date },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

newsSourceSchema.index({ enabled: 1, nextFetchAt: 1 });
newsSourceSchema.index({ catalogKey: 1 }, { unique: true, partialFilterExpression: { catalogKey: { $type: 'string' } } });
newsSourceSchema.index({ feedUrl: 1 }, { unique: true });

export type NewsSource = InferSchemaType<typeof newsSourceSchema>;
export type NewsSourceDocument = HydratedDocument<NewsSource>;
newsSourceSchema.add({ isTestData: TEST_DATA_FIELD });
export const NewsSourceModel = model('NewsSource', newsSourceSchema);

/** One row per fetch attempt (history shown in the admin). Expires after 30 days. */
const sourceFetchLogSchema = new Schema(
  {
    source: { type: Schema.Types.ObjectId, ref: 'NewsSource', required: true, index: true },
    trigger: { type: String, enum: ['schedule', 'manual', 'cron', 'test'], default: 'schedule' },
    status: { type: String, enum: ['success', 'not_modified', 'error', 'skipped'], required: true },
    httpStatus: { type: Number },
    itemsFound: { type: Number, default: 0 },
    itemsNew: { type: Number, default: 0 },
    itemsDuplicate: { type: Number, default: 0 },
    error: { type: String, default: '' },
    errorCode: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);
sourceFetchLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86400 });
sourceFetchLogSchema.index({ source: 1, createdAt: -1 });

export const SourceFetchLogModel = model('SourceFetchLog', sourceFetchLogSchema);
