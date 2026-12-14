import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion } from './shared';

export const CAMPAIGN_STATUSES = ['draft', 'sending', 'sent', 'partially_sent', 'failed'] as const;

const newsletterCampaignSchema = new Schema(
  {
    subject: { type: String, required: true, trim: true, maxlength: 150 },
    previewText: { type: String, trim: true, maxlength: 200, default: '' },
    /** Plain text intro; paragraphs separated by blank lines. Rendered safely (escaped) into the template. */
    intro: { type: String, trim: true, maxlength: 5000, default: '' },
    articles: [{ type: Schema.Types.ObjectId, ref: 'Article' }],
    /** Audience: empty = all active subscribers; otherwise subscribers of any of these categories (plus those with no preference). */
    categories: [{ type: Schema.Types.ObjectId, ref: 'Category' }],
    status: { type: String, enum: CAMPAIGN_STATUSES, default: 'draft', index: true },
    stats: {
      recipients: { type: Number, default: 0 },
      accepted: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
    },
    lastError: { type: String, default: '' },
    testSentTo: { type: [String], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sendStartedAt: { type: Date },
    sentAt: { type: Date },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

newsletterCampaignSchema.index({ createdAt: -1 });

export type NewsletterCampaign = InferSchemaType<typeof newsletterCampaignSchema>;
export const NewsletterCampaignModel = model('NewsletterCampaign', newsletterCampaignSchema);
