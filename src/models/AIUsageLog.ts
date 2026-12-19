import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

const aiUsageLogSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    article: { type: Schema.Types.ObjectId, ref: 'Article' },
    action: { type: String, enum: ['generate_article', 'regenerate_field', 'translate_article', 'moderate_submission', 'news_draft', 'social_caption', 'image_relevance'], required: true },
    submission: { type: Schema.Types.ObjectId, ref: 'PublicSubmission' },
    field: { type: String, default: '' },
    model: { type: String, required: true },
    provider: { type: String, default: '' },
    /** Estimated or provider-reported cost in USD (news automation only; 0 when unknown). */
    costUsd: { type: Number, default: 0 },
    costSource: { type: String, enum: ['provider', 'estimated', 'unknown', ''], default: '' },
    newsItem: { type: Schema.Types.ObjectId, ref: 'NewsItem' },
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    success: { type: Boolean, required: true },
    errorCode: { type: String, default: '' },
    errorMessage: { type: String, default: '' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

aiUsageLogSchema.index({ createdAt: -1 });

export type AIUsageLog = InferSchemaType<typeof aiUsageLogSchema>;
aiUsageLogSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const AIUsageLogModel = model('AIUsageLog', aiUsageLogSchema);
