import { Schema, model, type InferSchemaType } from 'mongoose';
import { IMAGE_LICENSES, stripVersion, TEST_DATA_FIELD } from './shared';

/**
 * One record per featured-image attempt for an article: the provenance of every image the system
 * placed (licensed photo or AI illustration) and the log of failed / skipped attempts.
 *
 * Kept outside the article so an editor's save (which only sends the visible image fields) can never
 * drop the licence evidence. The article's own `featuredImage.license/credit/licenseNote` repeat the
 * essentials for the public page and the publishing checks.
 */
/** licensed = Commons/Pexels/Pixabay; source = the story's own image from a reusable (public-domain/government) feed; card = branded news card drawn in code; ai = AI illustration. */
export const IMAGE_ASSET_KINDS = ['licensed', 'ai', 'source', 'card'] as const;
export const IMAGE_ASSET_STATUSES = ['success', 'failed', 'skipped'] as const;
export const LICENSED_IMAGE_PROVIDERS = ['wikimedia', 'pexels', 'pixabay'] as const;
export const AI_IMAGE_PROVIDERS = ['openrouter', 'openai'] as const;

const imageAssetSchema = new Schema(
  {
    article: { type: Schema.Types.ObjectId, ref: 'Article', required: true, index: true },
    kind: { type: String, enum: IMAGE_ASSET_KINDS, required: true },
    provider: { type: String, required: true },
    status: { type: String, enum: IMAGE_ASSET_STATUSES, required: true },
    trigger: { type: String, enum: ['automation', 'manual'], default: 'automation' },
    /** True while this asset is the article's featured image. */
    active: { type: Boolean, default: false },

    // Stored copy (Cloudinary)
    url: { type: String, default: '' },
    publicId: { type: String, default: '' },
    width: { type: Number },
    height: { type: Number },
    bytes: { type: Number },

    // Provenance / licence evidence (licensed photos)
    originalUrl: { type: String, default: '' },
    sourcePage: { type: String, default: '' },
    title: { type: String, default: '' },
    creator: { type: String, default: '' },
    licenseName: { type: String, default: '' },
    licenseUrl: { type: String, default: '' },
    license: { type: String, enum: IMAGE_LICENSES, default: '' },
    attributionRequired: { type: Boolean, default: false },
    attributionText: { type: String, default: '' },
    /** Plain-language status, e.g. "CC BY-SA 4.0 — reuse allowed with attribution". */
    copyrightStatus: { type: String, default: '' },
    /** The raw licence fields returned by the provider for this exact file (evidence). */
    evidence: { type: Schema.Types.Mixed, default: undefined },
    searchQuery: { type: String, default: '' },
    relevanceScore: { type: Number },
    /** Result of the AI relevance check that approved this photo. */
    relevanceNote: { type: String, default: '' },

    // AI generation
    model: { type: String, default: '' },
    prompt: { type: String, default: '' },
    costUsd: { type: Number, default: 0 },
    costSource: { type: String, enum: ['provider', 'estimated', ''], default: '' },
    durationMs: { type: Number, default: 0 },

    error: { type: String, default: '' },
    errorCode: { type: String, default: '' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

imageAssetSchema.index({ createdAt: -1 });
imageAssetSchema.index({ kind: 1, status: 1, createdAt: -1 });
imageAssetSchema.index({ article: 1, active: 1 });

export type ImageAsset = InferSchemaType<typeof imageAssetSchema>;
imageAssetSchema.add({ isTestData: TEST_DATA_FIELD });
export const ImageAssetModel = model('ImageAsset', imageAssetSchema);
