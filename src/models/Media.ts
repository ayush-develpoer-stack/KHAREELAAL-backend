import { Schema, model, type InferSchemaType } from 'mongoose';
import { DEMO_DATA_FIELD, IMAGE_LICENSES, stripVersion } from './shared';

const mediaSchema = new Schema(
  {
    publicId: { type: String, required: true, unique: true, trim: true },
    url: { type: String, required: true, trim: true },
    format: { type: String, trim: true },
    width: { type: Number },
    height: { type: Number },
    bytes: { type: Number },
    originalName: { type: String, trim: true, maxlength: 300, default: '' },
    alt: { type: String, trim: true, maxlength: 300, default: '' },
    caption: { type: String, trim: true, maxlength: 500, default: '' },
    credit: { type: String, trim: true, maxlength: 200, default: '' },
    license: { type: String, enum: IMAGE_LICENSES, default: '' },
    licenseNote: { type: String, trim: true, maxlength: 300, default: '' },
    usage: { type: String, enum: ['featured', 'content', 'avatar', 'branding', 'general', 'ad'], default: 'general', index: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

mediaSchema.add({ isDemoData: DEMO_DATA_FIELD });
mediaSchema.index({ createdAt: -1 });
mediaSchema.index({ alt: 'text', originalName: 'text', caption: 'text' }, { default_language: 'none' });

export type Media = InferSchemaType<typeof mediaSchema>;
export const MediaModel = model('Media', mediaSchema);
