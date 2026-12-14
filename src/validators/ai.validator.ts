import { z } from 'zod';
import { objectId, optionalTrimmed } from './common';

export const AI_LENGTHS = { short: 300, medium: 600, long: 1000 } as const;
export const REGENERABLE_FIELDS = [
  'title',
  'alternativeHeadlines',
  'subtitle',
  'excerpt',
  'content',
  'seoTitle',
  'metaDescription',
  'focusKeyword',
  'tags',
  'slug',
  'socialDescription',
] as const;
export type RegenerableField = (typeof REGENERABLE_FIELDS)[number];

export const generateArticleSchema = z
  .object({
    topic: z.string().trim().min(3, 'The topic must be at least 3 characters long').max(500),
    referenceHeadline: optionalTrimmed(300),
    sourceText: optionalTrimmed(15000),
    sourceUrls: z.array(z.string().trim().url().max(2048)).max(10).optional(),
    category: objectId,
    language: z.enum(['hi', 'en']).default('hi'),
    length: z.enum(['short', 'medium', 'long']).default('medium'),
    instructions: optionalTrimmed(2000),
    location: optionalTrimmed(100),
  })
  .strict();

export const regenerateFieldSchema = z.object({
  field: z.enum(REGENERABLE_FIELDS),
  articleId: objectId.optional(),
  language: z.enum(['hi', 'en']).default('hi'),
  instructions: optionalTrimmed(1000),
  /** Current editor state, so regeneration is grounded in what the editor sees. */
  context: z.object({
    title: optionalTrimmed(300),
    subtitle: optionalTrimmed(400),
    excerpt: optionalTrimmed(600),
    contentText: optionalTrimmed(20000),
    categoryName: optionalTrimmed(80),
    topic: optionalTrimmed(500),
    sourceText: optionalTrimmed(15000),
    focusKeyword: optionalTrimmed(100),
  }),
});

export const translateSchema = z.object({ articleId: objectId });
