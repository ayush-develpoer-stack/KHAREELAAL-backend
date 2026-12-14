import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD } from './shared';

export const SUBSCRIBER_STATUSES = ['pending', 'active', 'unsubscribed'] as const;
export type SubscriberStatus = (typeof SUBSCRIBER_STATUSES)[number];

/**
 * Double opt-in: a subscriber is "pending" until they click the confirmation link, and
 * only "active" subscribers ever receive campaigns.
 */
const newsletterSubscriberSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 200 },
    name: { type: String, trim: true, maxlength: 100, default: '' },
    categories: [{ type: Schema.Types.ObjectId, ref: 'Category' }],
    language: { type: String, enum: ['hi', 'en'], default: 'hi' },
    status: { type: String, enum: SUBSCRIBER_STATUSES, default: 'pending', index: true },
    /** SHA-256 of the pending confirmation token. */
    confirmTokenHash: { type: String, select: false },
    confirmTokenExpires: { type: Date, select: false },
    confirmationSentAt: { type: Date },
    confirmedAt: { type: Date },
    unsubscribedAt: { type: Date },
    consent: {
      at: { type: Date },
      text: { type: String, default: '' },
      source: { type: String, default: '' },
      ipHash: { type: String, default: '' },
    },
    lastSentAt: { type: Date },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

newsletterSubscriberSchema.index({ status: 1, createdAt: -1 });
newsletterSubscriberSchema.index({ categories: 1, status: 1 });

export type NewsletterSubscriber = InferSchemaType<typeof newsletterSubscriberSchema>;
newsletterSubscriberSchema.add({ isTestData: TEST_DATA_FIELD });
export const NewsletterSubscriberModel = model('NewsletterSubscriber', newsletterSubscriberSchema);
