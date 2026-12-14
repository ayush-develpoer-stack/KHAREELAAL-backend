import { z } from 'zod';
import { ARTICLE_STATUSES } from '../models/Article';
import { booleanish, httpUrl, imageInput, objectId, optionalTrimmed, paginationQuery, slugInput } from './common';

const sourceReference = z.object({
  title: optionalTrimmed(300).default(''),
  url: httpUrl.optional().default(''),
});

/** Tag entries may be existing tag IDs or new tag names (created on save). */
const tagEntry = z.string().trim().min(1).max(80);

const articleFields = {
  title: z.string().trim().min(5, 'The title must be at least 5 characters long').max(250),
  subtitle: optionalTrimmed(400),
  slug: slugInput.optional().or(z.literal('')),
  excerpt: optionalTrimmed(600),
  content: z.unknown().optional(),
  featuredImage: imageInput.optional(),
  category: objectId,
  tags: z.array(tagEntry).max(20).optional(),
  author: objectId.nullable().optional(),
  isFeatured: z.boolean().optional(),
  isTrending: z.boolean().optional(),
  isBreaking: z.boolean().optional(),
  isSpecial: z.boolean().optional(),
  seoTitle: optionalTrimmed(100),
  metaDescription: optionalTrimmed(200),
  focusKeyword: optionalTrimmed(100),
  socialTitle: optionalTrimmed(120),
  socialDescription: optionalTrimmed(300),
  canonicalUrl: httpUrl.optional(),
  location: optionalTrimmed(100),
  sourceReferences: z.array(sourceReference).max(20).optional(),
  /** Optional English version (status resets to "draft" on every change). */
  en: z
    .object({
      title: optionalTrimmed(250),
      subtitle: optionalTrimmed(400),
      excerpt: optionalTrimmed(600),
      content: z.unknown().optional(),
      seoTitle: optionalTrimmed(100),
      metaDescription: optionalTrimmed(200),
      socialTitle: optionalTrimmed(120),
      socialDescription: optionalTrimmed(300),
    })
    .optional(),
};

export const createArticleSchema = z.object(articleFields);
export const updateArticleSchema = z.object(articleFields).partial().extend({
  /** Optimistic concurrency: the updatedAt the editor loaded. Rejected with 409 if stale. */
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

export const flagsSchema = z
  .object({
    isFeatured: z.boolean(),
    isTrending: z.boolean(),
    isBreaking: z.boolean(),
    isSpecial: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one flag');

const reason = z.string().trim().min(5, 'The reason must be at least 5 characters long').max(2000);

export const reasonSchema = z.object({ reason });
export const noteSchema = z.object({ note: z.string().trim().max(2000).optional().default('') });
export const assignSchema = z.object({ userId: objectId, note: z.string().trim().max(2000).optional().default('') });
export const approveSchema = z.object({
  note: z.string().trim().max(2000).optional().default(''),
  approveAiContent: z.boolean().optional(),
});

export const publishSchema = z.object({
  /** Required true for AI-generated articles: the editor confirms human review. */
  approveAiContent: z.boolean().optional(),
});

export const scheduleSchema = z.object({
  /** ISO string, or "YYYY-MM-DDTHH:mm" interpreted as IST. */
  scheduledAt: z.string().trim().min(10).max(40),
  approveAiContent: z.boolean().optional(),
});

const dateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'तारीख YYYY-MM-DD प्रारूप में दें')
  .optional();

export const publicListQuery = paginationQuery.extend({
  category: z.string().trim().max(100).optional(),
  tag: z.string().trim().max(100).optional(),
  author: z.string().trim().max(140).optional(),
  q: z.string().trim().max(120).optional(),
  from: dateParam,
  to: dateParam,
  sort: z.enum(['latest', 'popular', 'relevance']).optional(),
  featured: booleanish.optional(),
  trending: booleanish.optional(),
  breaking: booleanish.optional(),
  special: booleanish.optional(),
  exclude: z.string().trim().max(500).optional(),
});

export const adminListQuery = paginationQuery.extend({
  status: z.enum(ARTICLE_STATUSES).optional(),
  category: objectId.optional(),
  author: objectId.optional(),
  q: z.string().trim().max(120).optional(),
  aiGenerated: booleanish.optional(),
  sort: z.enum(['updated', 'created', 'published', 'scheduled', 'views']).optional(),
  queue: z.enum(['review', 'approval', 'mine']).optional(),
  /** "My Articles" sections: groups of statuses. */
  group: z.enum(['drafts', 'pending', 'approved', 'published', 'rejected', 'changes']).optional(),
  createdBy: objectId.optional(),
});

export const slugParams = z.object({ slug: z.string().trim().min(1).max(200) });
