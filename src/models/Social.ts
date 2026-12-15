import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { stripVersion } from './shared';

/**
 * Social media automation: official APIs only (Meta Graph API for Facebook Pages and Instagram
 * professional accounts, LinkedIn Posts API for organisation pages).
 * Posts are only ever created from PUBLISHED articles. Each article gets at most one post per
 * platform (unique index), which is the idempotency guarantee against duplicate publishing.
 */
export const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'linkedin'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const SOCIAL_POST_STATUSES = [
  'pending_approval', // waiting for an editor (manual approval mode, or sensitive story)
  'queued', // approved; the worker (or "Publish now") will send it
  'publishing', // claimed by one worker; never sent twice
  'published',
  'failed', // see error; retry allowed unless the outcome is unknown
  'skipped', // e.g. Instagram without a usable image
  'cancelled',
] as const;
export type SocialPostStatus = (typeof SOCIAL_POST_STATUSES)[number];

/* ---------------- accounts ---------------- */

const socialAccountSchema = new Schema(
  {
    platform: { type: String, enum: SOCIAL_PLATFORMS, required: true, unique: true },
    /** Editors can switch a platform off without disconnecting it. */
    enabled: { type: Boolean, default: false },
    connected: { type: Boolean, default: false },
    /** Facebook Page id, Instagram professional account id, or LinkedIn organisation id. */
    externalId: { type: String, trim: true, maxlength: 100, default: '' },
    /** Display name returned by the platform when the token was verified. */
    name: { type: String, trim: true, maxlength: 200, default: '' },
    /** Facebook Page linked to the Instagram account (Instagram publishes with the Page token). */
    pageId: { type: String, trim: true, maxlength: 100, default: '' },
    /** AES-256-GCM encrypted access token. Never selected by default, never returned by the API. */
    tokenEnc: { type: String, select: false, default: '' },
    tokenLast4: { type: String, default: '' },
    tokenExpiresAt: { type: Date },
    connectedAt: { type: Date },
    connectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    lastCheckedAt: { type: Date },
    lastError: { type: String, maxlength: 1000, default: '' },
    /** The platform rejected the token or a permission: publishing stops until reconnected. */
    needsReconnect: { type: Boolean, default: false },
    lastPublishedAt: { type: Date },
  },
  { timestamps: true, toJSON: { transform: (_d, ret: any) => { delete ret.tokenEnc; return stripVersion(_d, ret); } } },
);
export type SocialAccount = InferSchemaType<typeof socialAccountSchema>;
export type SocialAccountDocument = HydratedDocument<SocialAccount>;
export const SocialAccountModel = model('SocialAccount', socialAccountSchema);

/* ---------------- posts ---------------- */

const attemptSchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    ok: { type: Boolean, default: false },
    code: { type: String, default: '' },
    message: { type: String, maxlength: 1000, default: '' },
    httpStatus: { type: Number },
  },
  { _id: false },
);

const socialPostSchema = new Schema(
  {
    article: { type: Schema.Types.ObjectId, ref: 'Article', required: true },
    platform: { type: String, enum: SOCIAL_PLATFORMS, required: true },
    status: { type: String, enum: SOCIAL_POST_STATUSES, default: 'pending_approval', index: true },
    caption: { type: String, maxlength: 2200, default: '' },
    hashtags: { type: [String], default: [] },
    link: { type: String, maxlength: 2048, default: '' },
    imageUrl: { type: String, maxlength: 2048, default: '' },
    /** Short text an editor may overlay on a branded image (suggestion only). */
    imageText: { type: String, maxlength: 200, default: '' },
    generatedBy: { type: String, enum: ['template', 'ai'], default: 'template' },
    aiProvider: { type: String, default: '' },
    aiModel: { type: String, default: '' },
    /** Why manual approval is required (sensitive topic, manual mode…). */
    approvalReason: { type: String, maxlength: 300, default: '' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    editedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    nextAttemptAt: { type: Date },
    /** Set while one worker sends the post; stale claims are never auto-retried (outcome unknown). */
    claimedBy: { type: String, default: '' },
    claimedAt: { type: Date },
    /** True when a request may have reached the platform but no answer came back: check before retrying. */
    outcomeUnknown: { type: Boolean, default: false },
    externalId: { type: String, default: '' },
    /** Instagram media container, reused on retry so a container is never published twice. */
    containerId: { type: String, default: '' },
    url: { type: String, maxlength: 2048, default: '' },
    error: { type: String, maxlength: 1000, default: '' },
    errorCode: { type: String, default: '' },
    history: { type: [attemptSchema], default: [] },
    publishedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);
// Idempotency: one post per article and platform, ever. Re-publishing an article never creates a second one.
socialPostSchema.index({ article: 1, platform: 1 }, { unique: true, name: 'social_post_once' });
socialPostSchema.index({ status: 1, nextAttemptAt: 1 });
socialPostSchema.index({ createdAt: -1 });
export type SocialPost = InferSchemaType<typeof socialPostSchema>;
export type SocialPostDocument = HydratedDocument<SocialPost>;
export const SocialPostModel = model('SocialPost', socialPostSchema);

/* ---------------- settings (singleton) ---------------- */

const socialSettingsSchema = new Schema(
  {
    key: { type: String, default: 'social', unique: true, immutable: true },
    /** Master switch: when off, publishing an article creates no social posts. */
    enabled: { type: Boolean, default: false },
    /** Send approved posts automatically. Off by default. */
    autoPublish: { type: Boolean, default: false },
    /** Every post waits for an editor. On by default. */
    manualApproval: { type: Boolean, default: true },
    /** Sensitive stories (politics, crime, health…) always need an editor, whatever the mode. */
    sensitiveRequireApproval: { type: Boolean, default: true, immutable: true },
    /** Write captions with the configured AI provider (uses the automation AI budget). Off = template. */
    aiCaptions: { type: Boolean, default: false },
    /** Retry failed posts automatically (only errors where nothing was published). */
    retryFailed: { type: Boolean, default: true },
    maxAttempts: { type: Number, min: 1, max: 5, default: 3 },
    /** Hashtags added to every post (without #). */
    defaultHashtags: { type: [String], default: [] },
    /** Language of captions and links. */
    language: { type: String, enum: ['hi', 'en'], default: 'hi' },
    /** Per-platform daily cap (Meta and LinkedIn limit API posts; stay well below them). */
    dailyLimitPerPlatform: { type: Number, min: 1, max: 50, default: 20 },
    /** Only articles published within this many hours can get a post (prevents old-news floods). */
    maxArticleAgeHours: { type: Number, min: 1, max: 720, default: 48 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);
export type SocialSettings = InferSchemaType<typeof socialSettingsSchema>;
export type SocialSettingsDocument = HydratedDocument<SocialSettings>;
export const SocialSettingsModel = model('SocialSettings', socialSettingsSchema);
