import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

const tagSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, unique: true, trim: true, maxlength: 100 },
    description: { type: String, trim: true, maxlength: 300, default: '' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

tagSchema.index({ name: 1 }, { collation: { locale: 'simple', strength: 2 } });

export type Tag = InferSchemaType<typeof tagSchema>;
tagSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const TagModel = model('Tag', tagSchema);
