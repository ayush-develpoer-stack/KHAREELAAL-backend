import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

/** In-dashboard notification for one staff user. Auto-deleted after 90 days. */
const notificationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, required: true, maxlength: 60 },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    message: { type: String, trim: true, maxlength: 1000, default: '' },
    /** Dashboard path, e.g. /news/edit/<id>. */
    link: { type: String, trim: true, maxlength: 300, default: '' },
    article: { type: Schema.Types.ObjectId, ref: 'Article' },
    submission: { type: Schema.Types.ObjectId, ref: 'PublicSubmission' },
    readAt: { type: Date },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

notificationSchema.index({ user: 1, readAt: 1, createdAt: -1 });
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400, name: 'notification_ttl' });

export type Notification = InferSchemaType<typeof notificationSchema>;
notificationSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const NotificationModel = model('Notification', notificationSchema);
