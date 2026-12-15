import { IMAGE_LICENSES } from '../models/shared';
import { z } from 'zod';
import { HOME_LAYOUTS } from '../models/Category';
import { httpUrl, imageInput, objectId, optionalTrimmed, slugInput, socialLinksInput } from './common';

const asciiSlug = z
  .string()
  .trim()
  .toLowerCase()
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'The slug must be in English, e.g. madhya-pradesh');

export const categorySchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: asciiSlug,
  englishName: optionalTrimmed(80),
  description: optionalTrimmed(500),
  parent: objectId.nullable().optional(),
  isDistrict: z.boolean().optional(),
  showInNav: z.boolean().optional(),
  navOrder: z.number().int().min(0).max(10000).optional(),
  showOnHome: z.boolean().optional(),
  homeOrder: z.number().int().min(0).max(10000).optional(),
  homeLayout: z.enum(HOME_LAYOUTS).optional(),
  homeTitle: optionalTrimmed(80),
  seoTitle: optionalTrimmed(70),
  metaDescription: optionalTrimmed(170),
  englishDescription: optionalTrimmed(500),
  intro: optionalTrimmed(3000),
  introEnglish: optionalTrimmed(3000),
  seoTitleEnglish: optionalTrimmed(70),
  metaDescriptionEnglish: optionalTrimmed(170),
  ogImage: imageInput.nullable().optional(),
  isActive: z.boolean().optional(),
});
export const updateCategorySchema = categorySchema.partial();

export const reorderCategoriesSchema = z.object({
  items: z
    .array(z.object({ id: objectId, navOrder: z.number().int().min(0).max(10000).optional(), homeOrder: z.number().int().min(0).max(10000).optional() }))
    .min(1)
    .max(500),
});

export const tagSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: slugInput.optional().or(z.literal('')),
  description: optionalTrimmed(300),
});
export const updateTagSchema = tagSchema.partial();

export const authorSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: slugInput.optional().or(z.literal('')),
  designation: optionalTrimmed(120),
  bio: optionalTrimmed(2000),
  email: z.string().trim().toLowerCase().email().max(200).optional().or(z.literal('')),
  avatar: imageInput.nullable().optional(),
  social: socialLinksInput.optional(),
  isDesk: z.boolean().optional(),
  user: objectId.nullable().optional(),
  isActive: z.boolean().optional(),
});
export const updateAuthorSchema = authorSchema.partial();

export const settingsSchema = z
  .object({
    siteName: z.string().trim().min(1).max(100),
    siteNameEnglish: optionalTrimmed(100),
    tagline: optionalTrimmed(200),
    taglineEnglish: optionalTrimmed(200),
    description: optionalTrimmed(500),
    descriptionEnglish: optionalTrimmed(500),
    logo: imageInput.nullable().optional(),
    dateline: optionalTrimmed(60),
    contactEmail: z.string().trim().email().max(200).optional().or(z.literal('')),
    contactPhone: optionalTrimmed(40),
    address: optionalTrimmed(400),
    editorName: optionalTrimmed(120),
    aboutText: optionalTrimmed(5000),
    footerText: optionalTrimmed(500),
    socialLinks: socialLinksInput,
    seo: z
      .object({
        defaultTitle: optionalTrimmed(100),
        titleTemplate: optionalTrimmed(60).refine((v) => !v || v.includes('%s'), 'The template must contain %s'),
        defaultDescription: optionalTrimmed(200),
        defaultTitleEnglish: optionalTrimmed(100),
        defaultDescriptionEnglish: optionalTrimmed(200),
        defaultKeywords: z.array(z.string().trim().max(60)).max(30),
        defaultOgImage: imageInput.nullable(),
        twitterHandle: optionalTrimmed(40),
        googleVerification: optionalTrimmed(200),
        bingVerification: optionalTrimmed(200),
        newsPublicationName: optionalTrimmed(100),
        organizationFoundingDate: optionalTrimmed(20),
      })
      .partial(),
    breakingTickerEnabled: z.boolean(),
    showDemoLabel: z.boolean(),
    articlesPerPage: z.number().int().min(6).max(48),
  })
  .partial();

export const mediaUpdateSchema = z.object({
  alt: optionalTrimmed(300),
  caption: optionalTrimmed(500),
  credit: optionalTrimmed(200),
  license: z.enum(IMAGE_LICENSES).optional(),
  licenseNote: optionalTrimmed(300),
});

export const mediaListQuery = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  q: z.string().trim().max(100).optional(),
  usage: z.enum(['featured', 'content', 'avatar', 'branding', 'general', 'ad']).optional(),
});

export const uploadFieldsSchema = z.object({
  alt: optionalTrimmed(300),
  caption: optionalTrimmed(500),
  credit: optionalTrimmed(200),
  license: z.enum(IMAGE_LICENSES).optional(),
  licenseNote: optionalTrimmed(300),
  usage: z.enum(['featured', 'content', 'avatar', 'branding', 'general', 'ad']).optional(),
});

export { httpUrl };
