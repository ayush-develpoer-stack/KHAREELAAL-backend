import { Schema, model, type InferSchemaType } from 'mongoose';
import { imageSubSchema, stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

export const HOME_LAYOUTS = ['grid', 'list', 'lead', 'compact'] as const;

const categorySchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    /** English/ASCII slug for clean URLs, e.g. madhya-pradesh */
    slug: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 100 },
    englishName: { type: String, trim: true, maxlength: 80, default: '' },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    parent: { type: Schema.Types.ObjectId, ref: 'Category', default: null, index: true },
    /** District categories are children of the "जिले" category and power district-wise news. */
    isDistrict: { type: Boolean, default: false, index: true },

    showInNav: { type: Boolean, default: true },
    navOrder: { type: Number, default: 100 },
    showOnHome: { type: Boolean, default: false },
    homeOrder: { type: Number, default: 100 },
    homeLayout: { type: String, enum: HOME_LAYOUTS, default: 'grid' },
    homeTitle: { type: String, trim: true, maxlength: 80, default: '' },

    englishDescription: { type: String, trim: true, maxlength: 500, default: '' },
    /** Optional intro text shown at the top of the category page (category-specific content for SEO). */
    intro: { type: String, trim: true, maxlength: 3000, default: '' },
    introEnglish: { type: String, trim: true, maxlength: 3000, default: '' },

    seoTitle: { type: String, trim: true, maxlength: 70, default: '' },
    metaDescription: { type: String, trim: true, maxlength: 170, default: '' },
    seoTitleEnglish: { type: String, trim: true, maxlength: 70, default: '' },
    metaDescriptionEnglish: { type: String, trim: true, maxlength: 170, default: '' },
    ogImage: { type: imageSubSchema, default: undefined },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

categorySchema.index({ showInNav: 1, navOrder: 1 });
categorySchema.index({ showOnHome: 1, homeOrder: 1 });

export type Category = InferSchemaType<typeof categorySchema>;
categorySchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const CategoryModel = model('Category', categorySchema);
