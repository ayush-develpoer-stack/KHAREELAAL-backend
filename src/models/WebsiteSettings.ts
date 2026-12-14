import { Schema, model, type InferSchemaType } from 'mongoose';
import { imageSubSchema, socialLinksSchema, stripVersion } from './shared';

/** Singleton document (key: "site") holding editable website configuration. */
const websiteSettingsSchema = new Schema(
  {
    key: { type: String, default: 'site', unique: true, immutable: true },
    siteName: { type: String, trim: true, maxlength: 100, default: 'खबरीलाल' },
    siteNameEnglish: { type: String, trim: true, maxlength: 100, default: 'KHAREELAAL' },
    tagline: { type: String, trim: true, maxlength: 200, default: 'मध्य प्रदेश, भारत और दुनिया की खबरें' },
    taglineEnglish: { type: String, trim: true, maxlength: 200, default: 'News from Madhya Pradesh, India and the world' },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    descriptionEnglish: { type: String, trim: true, maxlength: 500, default: '' },
    logo: { type: imageSubSchema, default: undefined },
    dateline: { type: String, trim: true, maxlength: 60, default: 'भोपाल' },

    contactEmail: { type: String, trim: true, maxlength: 200, default: '' },
    contactPhone: { type: String, trim: true, maxlength: 40, default: '' },
    address: { type: String, trim: true, maxlength: 400, default: '' },
    editorName: { type: String, trim: true, maxlength: 120, default: '' },
    aboutText: { type: String, trim: true, maxlength: 5000, default: '' },
    footerText: { type: String, trim: true, maxlength: 500, default: '' },

    socialLinks: { type: socialLinksSchema, default: () => ({}) },

    seo: {
      defaultTitle: { type: String, trim: true, maxlength: 100, default: '' },
      titleTemplate: { type: String, trim: true, maxlength: 60, default: '%s | खबरीलाल' },
      defaultDescription: { type: String, trim: true, maxlength: 200, default: '' },
      defaultTitleEnglish: { type: String, trim: true, maxlength: 100, default: '' },
      defaultDescriptionEnglish: { type: String, trim: true, maxlength: 200, default: '' },
      defaultKeywords: { type: [String], default: [] },
      defaultOgImage: { type: imageSubSchema, default: undefined },
      twitterHandle: { type: String, trim: true, maxlength: 40, default: '' },
      googleVerification: { type: String, trim: true, maxlength: 200, default: '' },
      bingVerification: { type: String, trim: true, maxlength: 200, default: '' },
      newsPublicationName: { type: String, trim: true, maxlength: 100, default: '' },
      organizationFoundingDate: { type: String, trim: true, maxlength: 20, default: '' },
    },

    breakingTickerEnabled: { type: Boolean, default: true },
    /** Show a small "डेमो" label on demo articles (npm run seed:demo) on the public site. */
    showDemoLabel: { type: Boolean, default: true },
    articlesPerPage: { type: Number, default: 12, min: 6, max: 48 },
    /**
     * Fields (dotted paths, e.g. "aboutText", "seo.defaultTitle") holding SAMPLE text from
     * `npm run seed:site-content`. Shown as "SAMPLE CONTENT" in the admin; a field leaves the list as
     * soon as an admin saves a different value. Never sent to the public site.
     */
    sampleFields: { type: [String], default: [] },
  },
  { timestamps: true, toJSON: { transform: stripVersion }, minimize: false },
);

export type WebsiteSettings = InferSchemaType<typeof websiteSettingsSchema>;
export const WebsiteSettingsModel = model('WebsiteSettings', websiteSettingsSchema);
