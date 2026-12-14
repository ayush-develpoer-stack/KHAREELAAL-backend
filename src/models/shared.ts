import { Schema } from 'mongoose';

/** Image reference stored on documents. `publicId` links back to Cloudinary / Media. */
export const imageSubSchema = new Schema(
  {
    url: { type: String, trim: true, maxlength: 2048 },
    publicId: { type: String, trim: true, maxlength: 300 },
    width: { type: Number },
    height: { type: Number },
    alt: { type: String, trim: true, maxlength: 300, default: '' },
    caption: { type: String, trim: true, maxlength: 500, default: '' },
    credit: { type: String, trim: true, maxlength: 200, default: '' },
  },
  { _id: false },
);

export const socialLinksSchema = new Schema(
  {
    facebook: { type: String, trim: true, default: '' },
    x: { type: String, trim: true, default: '' },
    youtube: { type: String, trim: true, default: '' },
    instagram: { type: String, trim: true, default: '' },
    whatsapp: { type: String, trim: true, default: '' },
    telegram: { type: String, trim: true, default: '' },
    linkedin: { type: String, trim: true, default: '' },
  },
  { _id: false },
);

export function stripVersion(_doc: unknown, ret: Record<string, unknown>) {
  delete ret.__v;
  return ret;
}

/**
 * Marker for development sample data (npm run seed:dev). Only documents with isTestData: true
 * are ever removed by npm run seed:clear; real records never carry the field.
 */
export const TEST_DATA_FIELD = { type: Boolean, index: { sparse: true } } as const;

/**
 * Marker for public-site demo content (npm run seed:demo). Separate from isTestData: demo articles
 * are published so the layout can be seen. Only documents with isDemoData: true are ever removed by
 * npm run seed:demo:clear.
 */
export const DEMO_DATA_FIELD = { type: Boolean, index: { sparse: true } } as const;
