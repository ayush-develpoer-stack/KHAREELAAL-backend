import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD } from './shared';
import { SOURCE_RIGHTS, SOURCE_TRUST } from './NewsSource';

/**
 * One story collected from a news source (headline, link, date, short description).
 * Never holds the full text or images of another publisher's article.
 *
 * Lifecycle:
 *   new ──(editor or auto)──▶ queued ──▶ generating ──▶ generated (Article draft exists)
 *                                                   └─▶ needs_research (insufficient usable facts)
 *                                                   └─▶ failed (provider/validation error; retry possible)
 *   new ──▶ duplicate (same story as an earlier item; linked via duplicateOf / cluster)
 *   new ──▶ ignored (rejected by an editor)
 */
export const NEWS_ITEM_STATUSES = ['new', 'queued', 'generating', 'generated', 'needs_research', 'duplicate', 'ignored', 'failed'] as const;
export type NewsItemStatus = (typeof NEWS_ITEM_STATUSES)[number];

export const VERIFICATION_STATUSES = ['not_checked', 'corroborated', 'official_source', 'single_source', 'conflicting', 'needs_research'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

const verificationSchema = new Schema(
  {
    status: { type: String, enum: VERIFICATION_STATUSES, default: 'not_checked' },
    /** Distinct sources in the story cluster (this item's source included). */
    sourceCount: { type: Number, default: 1 },
    hasOfficialSource: { type: Boolean, default: false },
    /** Machine-detected disagreements between sources (numbers, dates). Labelled as automated. */
    conflicts: { type: [String], default: [] },
    notes: { type: [String], default: [] },
    checkedAt: { type: Date },
  },
  { _id: false },
);

const newsItemSchema = new Schema(
  {
    source: { type: Schema.Types.ObjectId, ref: 'NewsSource', required: true, index: true },
    /** Snapshots taken at collection time, so later edits to the source don't rewrite history. */
    sourceName: { type: String, trim: true, maxlength: 120, required: true },
    rightsMode: { type: String, enum: SOURCE_RIGHTS, required: true },
    trustLevel: { type: String, enum: SOURCE_TRUST, default: 'medium' },
    priority: { type: Number, default: 5 },
    /** Auto-queue priority (breaking 300 > trending 200 > local 100 > rest 0); see hardBlocks.queueRank. */
    queueRank: { type: Number, default: 0 },
    language: { type: String, enum: ['hi', 'en'], default: 'hi' },

    guid: { type: String, trim: true, maxlength: 2048, default: '' },
    url: { type: String, required: true, trim: true, maxlength: 2048 },
    normalizedUrl: { type: String, required: true, trim: true, maxlength: 2048 },
    title: { type: String, required: true, trim: true, maxlength: 500 },
    normalizedTitle: { type: String, trim: true, maxlength: 500, default: '' },
    /** Plain-text feed summary (HTML stripped, capped). Discovery metadata, not article text. */
    description: { type: String, trim: true, maxlength: 1500, default: '' },
    /** The feed item's own image, stored ONLY for sources whose images may be reused (NewsSource.imagesReusable). */
    imageUrl: { type: String, trim: true, maxlength: 2048, default: '' },
    sourcePublishedAt: { type: Date },
    categoryHint: { type: String, trim: true, maxlength: 120, default: '' },
    /** Detected beats (keywords + source defaults). Discovery metadata; editors can filter on them. */
    topics: { type: [String], default: [], index: true },
    /** States / cities named in the headline or teaser (matched against known places and district categories). */
    locations: { type: [String], default: [] },
    /** Suggested existing category (location or beat match). The AI may still pick another valid one. */
    suggestedCategory: { type: Schema.Types.ObjectId, ref: 'Category' },

    status: { type: String, enum: NEWS_ITEM_STATUSES, default: 'new', index: true },
    /** First item of the story cluster. Equal to _id for the cluster leader. */
    cluster: { type: Schema.Types.ObjectId, ref: 'NewsItem', index: true },
    isClusterLeader: { type: Boolean, default: true },
    duplicateOf: { type: Schema.Types.ObjectId, ref: 'NewsItem' },
    similarity: { type: Number },

    article: { type: Schema.Types.ObjectId, ref: 'Article' },
    sensitivity: { type: [String], default: [] },
    verification: { type: verificationSchema, default: () => ({}) },
    /** Extra facts / notes an editor added before generation (treated as editor-supplied information). */
    editorNotes: { type: String, trim: true, maxlength: 5000, default: '' },

    attempts: { type: Number, default: 0 },
    /** Earliest time a queued item may be (re)tried — set by backoff after a transient AI failure. */
    nextAttemptAt: { type: Date },
    lastError: { type: String, default: '' },
    lockedBy: { type: String },
    lockedAt: { type: Date },
    generatedAt: { type: Date },
    /** Not drafted automatically: the source text already hits a hard-block (pre-check, saves an AI call). Editors may still generate it. */
    autoSkip: {
      type: new Schema({ at: { type: Date }, reasons: { type: [String], default: [] } }, { _id: false }),
      default: undefined,
    },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

newsItemSchema.index({ normalizedUrl: 1 }, { unique: true, name: 'unique_normalized_url' });
newsItemSchema.index({ status: 1, priority: -1, createdAt: -1 });
newsItemSchema.index({ status: 1, queueRank: -1, sourcePublishedAt: -1 });
newsItemSchema.index({ createdAt: -1 });
newsItemSchema.index({ cluster: 1, createdAt: -1 });
// One article per item, enforced by the database as well as by the claim logic.
newsItemSchema.index({ article: 1 }, { unique: true, partialFilterExpression: { article: { $type: 'objectId' } }, name: 'one_item_per_article' });

export type NewsItem = InferSchemaType<typeof newsItemSchema>;
export type NewsItemDocument = HydratedDocument<NewsItem>;
newsItemSchema.add({ isTestData: TEST_DATA_FIELD });
export const NewsItemModel = model('NewsItem', newsItemSchema);
