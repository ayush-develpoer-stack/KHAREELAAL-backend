import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { imageSubSchema, stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

/**
 * Editorial workflow:
 *   draft → submitted → under_review → editor_approved → admin_approved → scheduled/published
 *   (review can send it to changes_requested or rejected; the author edits and resubmits)
 */
export const ARTICLE_STATUSES = [
  'draft',
  'submitted',
  'under_review',
  'changes_requested',
  'editor_approved',
  'admin_approved',
  'scheduled',
  'published',
  'rejected',
  'archived',
] as const;

/** Statuses in which the author (without edit_any) may still change the article. */
export const AUTHOR_EDITABLE_STATUSES: ArticleStatus[] = ['draft', 'changes_requested', 'rejected'];
/** Statuses after final approval: only users with articles.approve may edit. */
export const APPROVED_STATUSES: ArticleStatus[] = ['admin_approved', 'scheduled', 'published'];

export const TRANSLATION_STATUSES = ['none', 'ai_draft', 'draft', 'reviewed'] as const;
export type ArticleStatus = (typeof ARTICLE_STATUSES)[number];
export type TranslationStatus = (typeof TRANSLATION_STATUSES)[number];

const sourceReferenceSchema = new Schema(
  {
    title: { type: String, trim: true, maxlength: 300, default: '' },
    url: { type: String, trim: true, maxlength: 2048, default: '' },
  },
  { _id: false },
);

export const FACT_CHECK_STATUSES = ['not_checked', 'partially_verified', 'verified', 'conflicting', 'needs_review'] as const;
export type FactCheckStatus = (typeof FACT_CHECK_STATUSES)[number];

const factClaimSchema = new Schema(
  {
    text: { type: String, trim: true, maxlength: 400 },
    /** confirmed | official_claim | allegation (as classified by the draft, shown to the editor). */
    type: { type: String, trim: true, maxlength: 30 },
    /** Names of the cited sources. */
    sources: { type: [String], default: [] },
    /** supported | partial | unsupported | conflict: automated metadata check, never a verification. */
    check: { type: String, trim: true, maxlength: 20 },
    detail: { type: String, trim: true, maxlength: 400, default: '' },
  },
  { _id: false },
);

const internalLinkSchema = new Schema(
  {
    article: { type: Schema.Types.ObjectId, ref: 'Article' },
    title: { type: String, trim: true, maxlength: 250 },
    slug: { type: String, trim: true, maxlength: 120 },
  },
  { _id: false },
);

const imageSuggestionSchema = new Schema(
  {
    alt: { type: String, trim: true, maxlength: 300, default: '' },
    caption: { type: String, trim: true, maxlength: 500, default: '' },
    /** What kind of image would fit (for searching the newsroom's own/licensed library). */
    brief: { type: String, trim: true, maxlength: 300, default: '' },
    /** Neutral English keywords for the licensed-photo search (no personal names). */
    searchTerms: { type: String, trim: true, maxlength: 120, default: '' },
  },
  { _id: false },
);

const aiMetaSchema = new Schema(
  {
    model: { type: String, trim: true },
    topic: { type: String, trim: true, maxlength: 500 },
    generatedAt: { type: Date },
    alternativeHeadlines: { type: [String], default: [] },
    /** Facts the model flagged as missing / needing verification. Shown to editors. */
    verificationNotes: { type: [String], default: [] },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    /* --- News automation (absent on all other articles) --- */
    provider: { type: String, trim: true },
    /** The collected story this draft was generated from. */
    newsItem: { type: Schema.Types.ObjectId, ref: 'NewsItem' },
    /**
     * Fact-check status (see FACT_CHECK_STATUSES): not_checked, partially_verified, verified, conflicting, needs_review.
     * "verified" is only ever set by an editor's explicit action, never by the AI or the automated checks.
     */
    verificationStatus: { type: String, trim: true },
    /** Source coverage of the story cluster (official_source, corroborated, single_source, conflicting…). */
    sourceCoverage: { type: String, trim: true },
    /** Key factual claims and the result of the automated cross-check against the cited source metadata. */
    claims: { type: [factClaimSchema], default: undefined },
    /** Editor's account of how the facts were checked (latest), plus status history in the article history. */
    editorVerificationNote: { type: String, trim: true, maxlength: 1000 },
    /** Existing published KHAREELAAL articles suggested for internal links (never invented URLs). */
    internalLinks: { type: [internalLinkSchema], default: undefined },
    /** Text-only suggestions for the editor's own/licensed image (the AI never selects or fetches images). */
    imageSuggestion: { type: imageSuggestionSchema, default: undefined },
    /** True when the secondary provider produced this draft because the primary failed. */
    fallbackUsed: { type: Boolean },
    /** Topics that need mandatory human verification (politics, crime, communal, health, finance). */
    sensitivity: { type: [String], default: undefined },
    /** When true, an editor must mark the facts as verified before the article can be approved or published. */
    requiresEditorVerification: { type: Boolean },
    editorVerifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    editorVerifiedAt: { type: Date },
    estimatedCostUsd: { type: Number },
    /** Outcome of the automatic-publishing evaluation (see services/newsAutomation/autoPublish.ts). */
    autoPublish: { type: new Schema(
      {
        /** published | ready (eligible, manual approval mode) | held (needs an editor) | quality_rejected | off (auto-publishing disabled: dry run) */
        decision: { type: String, trim: true },
        checkedAt: { type: Date },
        publishedAt: { type: Date },
        /** Each check with its result, exactly as evaluated. Machine checks, never a verification of truth. */
        checks: {
          type: [new Schema({ key: String, label: String, passed: Boolean, detail: String }, { _id: false })],
          default: undefined,
        },
        reasons: { type: [String], default: undefined },
        /** 'recheck' when decided by the re-check action. */
        mode: { type: String, trim: true },
        /** Local rewrites made before publishing (no AI): removed risky / unsupported / copied sentences, added source note. */
        rewrites: { type: [new Schema({ kind: String, reason: String, text: String }, { _id: false })], default: undefined },
        removedPlaceholders: { type: Number },
      },
      { _id: false },
    ), default: undefined },
    /**
     * Featured-image job (services/newsAutomation/images). `status: running` doubles as a lock so two
     * workers never fetch / generate an image for the same article at once (no duplicate charges).
     */
    imageJob: { type: new Schema(
      {
        status: { type: String, enum: ['running', 'done', 'pending', 'failed'], default: 'pending' },
        /** licensed | ai: what is currently set as the featured image. */
        kind: { type: String, default: '' },
        provider: { type: String, default: '' },
        attempts: { type: Number, default: 0 },
        lastError: { type: String, default: '' },
        startedAt: { type: Date },
        updatedAt: { type: Date },
      },
      { _id: false },
    ), default: undefined },
  },
  { _id: false },
);

/** English version. Shown publicly only once its status is "reviewed". */
const englishSchema = new Schema(
  {
    title: { type: String, trim: true, maxlength: 250, default: '' },
    subtitle: { type: String, trim: true, maxlength: 400, default: '' },
    excerpt: { type: String, trim: true, maxlength: 600, default: '' },
    content: { type: Schema.Types.Mixed, default: undefined },
    contentText: { type: String, default: '', select: false },
    seoTitle: { type: String, trim: true, maxlength: 100, default: '' },
    metaDescription: { type: String, trim: true, maxlength: 200, default: '' },
    socialTitle: { type: String, trim: true, maxlength: 120, default: '' },
    socialDescription: { type: String, trim: true, maxlength: 300, default: '' },
    status: { type: String, enum: TRANSLATION_STATUSES, default: 'none' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    aiGenerated: { type: Boolean, default: false },
  },
  { _id: false, minimize: false },
);

const workflowSchema = new Schema(
  {
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    submittedAt: { type: Date },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewStartedAt: { type: Date },
    editorApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    editorApprovedAt: { type: Date },
    adminApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    adminApprovedAt: { type: Date },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Latest reviewer feedback (changes requested / rejection reason). Full trail in ArticleHistory. */
    feedback: { type: String, trim: true, maxlength: 2000, default: '' },
    feedbackBy: { type: Schema.Types.ObjectId, ref: 'User' },
    feedbackAt: { type: Date },
  },
  { _id: false },
);

const articleSchema = new Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 250 },
    subtitle: { type: String, trim: true, maxlength: 400, default: '' },
    slug: { type: String, required: true, unique: true, trim: true, maxlength: 120 },
    excerpt: { type: String, trim: true, maxlength: 600, default: '' },
    /** Sanitised ProseMirror/TipTap JSON document. */
    content: { type: Schema.Types.Mixed, required: true },
    /** Plain text derived from `content`; used for full-text search. Never sent in list responses. */
    contentText: { type: String, default: '', select: false },
    readingTime: { type: Number, default: 1 },
    featuredImage: { type: imageSubSchema, default: undefined },
    /** Cloudinary public IDs used by this article (featured + body). Kept in sync on save; used for safe media deletion. */
    imagePublicIds: { type: [String], default: [], index: true },

    category: { type: Schema.Types.ObjectId, ref: 'Category', required: true, index: true },
    tags: [{ type: Schema.Types.ObjectId, ref: 'Tag', index: true }],
    author: { type: Schema.Types.ObjectId, ref: 'Author', index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },

    status: { type: String, enum: ARTICLE_STATUSES, default: 'draft', index: true },
    isFeatured: { type: Boolean, default: false },
    isTrending: { type: Boolean, default: false },
    isBreaking: { type: Boolean, default: false },
    isSpecial: { type: Boolean, default: false },

    seoTitle: { type: String, trim: true, maxlength: 100, default: '' },
    metaDescription: { type: String, trim: true, maxlength: 200, default: '' },
    focusKeyword: { type: String, trim: true, maxlength: 100, default: '' },
    socialTitle: { type: String, trim: true, maxlength: 120, default: '' },
    socialDescription: { type: String, trim: true, maxlength: 300, default: '' },
    canonicalUrl: { type: String, trim: true, maxlength: 2048, default: '' },
    location: { type: String, trim: true, maxlength: 100, default: '' },

    publishedAt: { type: Date, index: true },
    scheduledAt: { type: Date },
    /** Last meaningful editorial update after first publication (shown as "अपडेट"). */
    contentUpdatedAt: { type: Date },

    aiGenerated: { type: Boolean, default: false, index: true },
    ai: { type: aiMetaSchema, default: undefined },
    sourceReferences: { type: [sourceReferenceSchema], default: [] },

    workflow: { type: workflowSchema, default: () => ({}) },
    /** Present when the article was created from a reader's public submission. */
    sourceSubmission: { type: Schema.Types.ObjectId, ref: 'PublicSubmission' },

    /** Hindi is the primary language; English is optional. */
    en: { type: englishSchema, default: () => ({}) },

    views: { type: Number, default: 0 },
    uniqueViews: { type: Number, default: 0 },
    lastViewedAt: { type: Date },
  },
  { timestamps: true, toJSON: { transform: stripVersion }, minimize: false },
);

// Public listing queries: status + publishedAt, optionally narrowed by category / flags.
articleSchema.index({ status: 1, publishedAt: -1 });
articleSchema.index({ status: 1, category: 1, publishedAt: -1 });
// Newest-first with the _id tie-breaker (stable pagination) served straight from the index.
articleSchema.index({ status: 1, publishedAt: -1, _id: -1 });
articleSchema.index({ status: 1, category: 1, publishedAt: -1, _id: -1 });
articleSchema.index({ status: 1, isFeatured: 1, publishedAt: -1 });
articleSchema.index({ status: 1, isTrending: 1, publishedAt: -1 });
articleSchema.index({ status: 1, isBreaking: 1, publishedAt: -1 });
articleSchema.index({ status: 1, views: -1 });
articleSchema.index({ updatedAt: -1 });
articleSchema.index({ createdBy: 1, status: 1, updatedAt: -1 });
articleSchema.index({ status: 1, 'en.status': 1, publishedAt: -1 });
// AI News Automation dashboard counts (partial: only automated articles carry ai.newsItem).
articleSchema.index({ 'ai.newsItem': 1, status: 1 }, { partialFilterExpression: { 'ai.newsItem': { $exists: true } }, name: 'automation_articles' });
articleSchema.index(
  { title: 'text', subtitle: 'text', excerpt: 'text', contentText: 'text', focusKeyword: 'text' },
  {
    name: 'article_text_search',
    default_language: 'none', // no stemming: works for Hindi and English alike
    weights: { title: 10, focusKeyword: 6, subtitle: 4, excerpt: 3, contentText: 1 },
  },
);

export type Article = InferSchemaType<typeof articleSchema>;
export type ArticleDocument = HydratedDocument<Article>;
articleSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const ArticleModel = model('Article', articleSchema);
