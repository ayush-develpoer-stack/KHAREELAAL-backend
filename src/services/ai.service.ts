import { z } from 'zod';
import { env } from '../config/env';
import { AIUsageLogModel, ArticleModel, CategoryModel } from '../models';
import { ApiError } from '../utils/ApiError';
import { blocksToDoc, type SimpleBlock } from '../utils/richText';
import { slugify } from '../utils/slug';
import { AI_LENGTHS, type RegenerableField } from '../validators/ai.validator';
import { createArticle, getArticleForAdmin } from './article.service';
import { recordHistory, type WorkflowActor } from './publish.service';
import { hasPermission } from './rbac.service';
import { chatJson, type ChatMessage } from './openrouter.service';

/* ----------------------------------------------------------------------------
 * Prompting
 * ------------------------------------------------------------------------- */

const EDITORIAL_RULES = `
आप एक भारतीय हिंदी समाचार संस्थान के डेस्क पर काम करने वाले सहायक हैं। आप केवल एक ड्राफ़्ट तैयार करते हैं — इसे प्रकाशित करने से पहले मानव संपादक इसकी जाँच करेगा।

कड़े नियम (इनका उल्लंघन कभी न करें):
1. केवल वही तथ्य लिखें जो उपयोगकर्ता द्वारा दिए गए विषय, शीर्षक या स्रोत सामग्री में स्पष्ट रूप से मौजूद हैं।
2. कोई भी उद्धरण (quote), आँकड़ा, तारीख, समय, नाम, पद, स्थान, संख्या, संस्था या स्रोत अपनी ओर से न गढ़ें।
3. यदि किसी ज़रूरी तथ्य की जानकारी नहीं दी गई है, तो उसे अनुमान से न भरें। पाठ में उस स्थान पर "[पुष्टि करें: <क्या जानकारी चाहिए>]" लिखें और उसे "missingInformation" सूची में जोड़ें।
4. जो दावे स्रोत में हैं पर सत्यापित नहीं लगते, उन्हें "बताया जा रहा है", "के अनुसार" जैसे शब्दों से उचित रूप से श्रेय दें और "verificationNotes" में उल्लेख करें।
5. निष्पक्ष, तटस्थ और तथ्यात्मक समाचार शैली अपनाएँ। सनसनीखेज़, भ्रामक या क्लिकबेट शीर्षक न बनाएँ। मानहानिकारक या पक्षपाती भाषा से बचें।
6. स्रोत सामग्री को शब्दशः कॉपी न करें; अपने शब्दों में पुनर्लेखन करें।
7. उत्तर केवल मान्य JSON ऑब्जेक्ट में दें, कोई अतिरिक्त टेक्स्ट या markdown code fence नहीं।
`.trim();

function languageLine(language: 'hi' | 'en') {
  return language === 'hi'
    ? 'भाषा: सरल, शुद्ध और मानक हिंदी (देवनागरी)। आवश्यक अंग्रेज़ी शब्द (जैसे संस्थाओं के नाम) देवनागरी या मूल रूप में रख सकते हैं।'
    : 'Language: clear, neutral news English.';
}

const ARTICLE_JSON_SHAPE = `{
  "headline": "मुख्य शीर्षक (60-90 अक्षर)",
  "alternativeHeadlines": ["वैकल्पिक शीर्षक 1", "वैकल्पिक शीर्षक 2", "वैकल्पिक शीर्षक 3"],
  "subtitle": "उप-शीर्षक, एक वाक्य",
  "excerpt": "संक्षिप्त विवरण, 1-2 वाक्य (अधिकतम 220 अक्षर)",
  "body": [
    { "type": "paragraph", "text": "पहला पैराग्राफ़ — क्या, कब, कहाँ, कौन (केवल ज्ञात तथ्य)" },
    { "type": "heading", "text": "उपशीर्षक" },
    { "type": "paragraph", "text": "... **महत्वपूर्ण शब्द** bold के लिए दो तारांकन ..." },
    { "type": "list", "items": ["बिंदु 1", "बिंदु 2"] }
  ],
  "seoTitle": "SEO शीर्षक (अधिकतम 60 अक्षर)",
  "metaDescription": "मेटा विवरण (140-160 अक्षर)",
  "focusKeyword": "मुख्य कीवर्ड",
  "tags": ["टैग1", "टैग2", "टैग3", "टैग4"],
  "slug": "english-url-slug-in-lowercase",
  "socialDescription": "सोशल मीडिया के लिए 1-2 वाक्य",
  "missingInformation": ["कौन सी ज़रूरी जानकारी उपलब्ध नहीं थी"],
  "verificationNotes": ["कौन से दावे प्रकाशन से पहले सत्यापित करने हैं"]
}`;

/* ----------------------------------------------------------------------------
 * Output validation (lenient: models vary; we coerce what we can)
 * ------------------------------------------------------------------------- */

const str = (max: number) => z.preprocess((v) => (typeof v === 'string' ? v.trim().slice(0, max) : ''), z.string());
const strList = (maxItems: number, maxLen: number) =>
  z.preprocess(
    (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x: string) => x.trim().slice(0, maxLen)).slice(0, maxItems) : []),
    z.array(z.string()),
  );

const blockSchema = z.object({
  type: z.preprocess((v) => (['heading', 'paragraph', 'list', 'quote'].includes(String(v)) ? v : 'paragraph'), z.enum(['heading', 'paragraph', 'list', 'quote'])),
  text: z.string().optional(),
  items: z.array(z.string()).optional(),
});

const articleOutputSchema = z.object({
  headline: str(250).refine((v) => v.length >= 5, 'The AI did not return a headline'),
  alternativeHeadlines: strList(5, 250),
  subtitle: str(400),
  excerpt: str(600),
  body: z.preprocess((v) => {
    if (typeof v === 'string') return v.split(/\n{2,}/).map((text) => ({ type: 'paragraph', text }));
    return Array.isArray(v) ? v : [];
  }, z.array(blockSchema).min(1, 'The AI did not return the article body')),
  seoTitle: str(100),
  metaDescription: str(200),
  focusKeyword: str(100),
  tags: strList(10, 60),
  slug: str(120),
  socialDescription: str(300),
  missingInformation: strList(20, 300),
  verificationNotes: strList(20, 300),
});
type ArticleOutput = z.infer<typeof articleOutputSchema>;

function parseOutput<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ApiError(502, `The AI response is incomplete: ${result.error.issues[0]?.message || 'invalid structure'}. Please try again.`, 'AI_INVALID_RESPONSE');
  }
  return result.data;
}

/* ----------------------------------------------------------------------------
 * Usage logging
 * ------------------------------------------------------------------------- */

export async function logUsage(entry: {
  user?: string;
  action: 'generate_article' | 'regenerate_field' | 'translate_article' | 'moderate_submission';
  field?: string;
  model: string;
  article?: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  durationMs?: number;
  error?: unknown;
}) {
  await AIUsageLogModel.create({
    user: entry.user,
    action: entry.action,
    field: entry.field || '',
    model: entry.model,
    article: entry.article,
    ...(entry.usage || {}),
    durationMs: entry.durationMs || 0,
    success: !entry.error,
    errorCode: entry.error instanceof ApiError ? entry.error.code : entry.error ? 'UNKNOWN' : '',
    errorMessage: entry.error instanceof Error ? entry.error.message.slice(0, 500) : '',
  }).catch(() => undefined); // logging must never break the request
}

/* ----------------------------------------------------------------------------
 * Generate a full article → saved as an AI draft (never published)
 * ------------------------------------------------------------------------- */

export interface GenerateInput {
  topic: string;
  referenceHeadline?: string;
  sourceText?: string;
  sourceUrls?: string[];
  category: string;
  language: 'hi' | 'en';
  length: 'short' | 'medium' | 'long';
  instructions?: string;
  location?: string;
}

export async function generateArticleDraft(input: GenerateInput, actor: WorkflowActor) {
  const userId = actor.id;
  const category = await CategoryModel.findById(input.category).lean();
  if (!category) throw ApiError.badRequest('The selected category does not exist');

  const words = AI_LENGTHS[input.length];
  const userPrompt = [
    `कार्य: नीचे दी गई जानकारी के आधार पर "${category.name}" श्रेणी के लिए लगभग ${words} शब्दों का समाचार लेख तैयार करें।`,
    languageLine(input.language),
    `विषय: ${input.topic}`,
    input.referenceHeadline ? `संदर्भ शीर्षक: ${input.referenceHeadline}` : '',
    input.location ? `स्थान/डेटलाइन: ${input.location}` : '',
    input.sourceText
      ? `स्रोत सामग्री (केवल इसी से तथ्य लें):\n"""\n${input.sourceText}\n"""`
      : 'स्रोत सामग्री: उपलब्ध नहीं। इसलिए केवल विषय में दी गई जानकारी का उपयोग करें; हर विशिष्ट तथ्य के लिए "[पुष्टि करें: ...]" का प्रयोग करें और missingInformation भरें।',
    input.sourceUrls?.length ? `संदर्भ लिंक (आपने इन्हें खोला नहीं है; इनसे तथ्य अनुमानित न करें): ${input.sourceUrls.join(', ')}` : '',
    input.instructions ? `संपादक के अतिरिक्त निर्देश: ${input.instructions}` : '',
    `उत्तर इसी JSON संरचना में दें:\n${ARTICLE_JSON_SHAPE}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: EDITORIAL_RULES },
    { role: 'user', content: userPrompt },
  ];

  let output: ArticleOutput;
  let model = env.OPENROUTER_MODEL;
  let usage;
  let durationMs = 0;
  try {
    const result = await chatJson(messages, { maxTokens: Math.max(2500, words * 6), temperature: 0.3 });
    model = result.model;
    usage = result.usage;
    durationMs = result.durationMs;
    output = parseOutput(articleOutputSchema, result.data);
  } catch (error) {
    await logUsage({ user: userId, action: 'generate_article', model, usage, durationMs, error });
    throw error;
  }

  const slugBase = output.slug && /^[a-z0-9-]+$/.test(slugify(output.slug)) ? slugify(output.slug) : output.headline;
  const article = await createArticle(
    {
      title: output.headline,
      subtitle: output.subtitle,
      excerpt: output.excerpt,
      slug: slugify(slugBase),
      content: blocksToDoc(output.body as SimpleBlock[]),
      category: input.category,
      tags: output.tags,
      seoTitle: output.seoTitle,
      metaDescription: output.metaDescription,
      focusKeyword: output.focusKeyword,
      socialDescription: output.socialDescription,
      location: input.location,
      sourceReferences: (input.sourceUrls || []).map((url) => ({ title: '', url })),
    },
    actor,
    {
      aiGenerated: true,
      ai: {
        model,
        topic: input.topic,
        generatedAt: new Date(),
        alternativeHeadlines: output.alternativeHeadlines,
        verificationNotes: [...output.missingInformation.map((m) => `Missing: ${m}`), ...output.verificationNotes],
      },
    },
  );

  await logUsage({ user: userId, action: 'generate_article', model, article: String(article._id), usage, durationMs });
  return article;
}

/* ----------------------------------------------------------------------------
 * Regenerate a single field — returns a suggestion, never writes to the article.
 * The editor applies it only if the request succeeds, so existing content is safe.
 * ------------------------------------------------------------------------- */

const FIELD_INSTRUCTIONS: Record<RegenerableField, string> = {
  title: '"value": एक नया तथ्यात्मक समाचार शीर्षक (60-90 अक्षर)',
  alternativeHeadlines: '"value": 3 से 5 वैकल्पिक शीर्षकों की array',
  subtitle: '"value": एक वाक्य का उप-शीर्षक',
  excerpt: '"value": 1-2 वाक्य का संक्षिप्त विवरण (अधिकतम 220 अक्षर)',
  content:
    '"value": लेख के मुख्य भाग का पुनर्लेखन, blocks की array — [{"type":"paragraph"|"heading"|"list"|"quote","text":"...","items":["..."]}]। केवल दिए गए पाठ के तथ्य रखें।',
  seoTitle: '"value": SEO शीर्षक (अधिकतम 60 अक्षर), फ़ोकस कीवर्ड सहित',
  metaDescription: '"value": मेटा विवरण (140-160 अक्षर)',
  focusKeyword: '"value": एक मुख्य कीवर्ड या वाक्यांश',
  tags: '"value": 4 से 8 प्रासंगिक टैग की array',
  slug: '"value": अंग्रेज़ी lowercase URL slug, शब्द hyphen से जुड़े (अधिकतम 8 शब्द)',
  socialDescription: '"value": सोशल मीडिया पोस्ट के लिए 1-2 वाक्य, बिना क्लिकबेट',
};

export interface RegenerateInput {
  field: RegenerableField;
  articleId?: string;
  language: 'hi' | 'en';
  instructions?: string;
  context: {
    title?: string;
    subtitle?: string;
    excerpt?: string;
    contentText?: string;
    categoryName?: string;
    topic?: string;
    sourceText?: string;
    focusKeyword?: string;
  };
}

export async function regenerateField(input: RegenerateInput, userId: string) {
  const c = input.context;
  if (!c.title && !c.contentText && !c.topic) throw ApiError.badRequest('A title, topic or article text is required to regenerate');

  const prompt = [
    `कार्य: नीचे दिए गए समाचार के लिए केवल "${input.field}" फ़ील्ड का नया संस्करण तैयार करें।`,
    languageLine(input.language),
    c.categoryName ? `श्रेणी: ${c.categoryName}` : '',
    c.topic ? `विषय: ${c.topic}` : '',
    c.title ? `वर्तमान शीर्षक: ${c.title}` : '',
    c.subtitle ? `उप-शीर्षक: ${c.subtitle}` : '',
    c.excerpt ? `संक्षिप्त विवरण: ${c.excerpt}` : '',
    c.focusKeyword ? `फ़ोकस कीवर्ड: ${c.focusKeyword}` : '',
    c.contentText ? `लेख का पाठ (तथ्यों का एकमात्र स्रोत):\n"""\n${c.contentText.slice(0, 12000)}\n"""` : '',
    c.sourceText ? `मूल स्रोत सामग्री:\n"""\n${c.sourceText.slice(0, 8000)}\n"""` : '',
    input.instructions ? `संपादक के निर्देश: ${input.instructions}` : '',
    `उत्तर JSON में दें: { ${FIELD_INSTRUCTIONS[input.field]}, "notes": ["कोई भी तथ्य जो सत्यापन योग्य है"] }`,
  ]
    .filter(Boolean)
    .join('\n\n');

  let model = env.OPENROUTER_MODEL;
  try {
    const result = await chatJson<{ value?: unknown; notes?: unknown }>(
      [
        { role: 'system', content: EDITORIAL_RULES },
        { role: 'user', content: prompt },
      ],
      { maxTokens: input.field === 'content' ? 5000 : 800, temperature: 0.5 },
    );
    model = result.model;
    const value = normaliseFieldValue(input.field, result.data?.value);
    const notes = Array.isArray(result.data?.notes) ? result.data!.notes.filter((n): n is string => typeof n === 'string').slice(0, 10) : [];
    await logUsage({ user: userId, action: 'regenerate_field', field: input.field, model, article: input.articleId, usage: result.usage, durationMs: result.durationMs });
    return { field: input.field, value, notes, model };
  } catch (error) {
    await logUsage({ user: userId, action: 'regenerate_field', field: input.field, model, article: input.articleId, error });
    throw error;
  }
}

function normaliseFieldValue(field: RegenerableField, value: unknown) {
  const invalid = () => new ApiError(502, 'The value returned by the AI is invalid. Please try again.', 'AI_INVALID_RESPONSE');
  switch (field) {
    case 'alternativeHeadlines':
    case 'tags': {
      const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\n]/) : [];
      const clean = list.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((v) => v.trim().replace(/^#/, '')).slice(0, 10);
      if (!clean.length) throw invalid();
      return clean;
    }
    case 'content': {
      const blocks = Array.isArray(value)
        ? value
        : typeof value === 'string'
          ? value.split(/\n{2,}/).map((text) => ({ type: 'paragraph', text }))
          : [];
      const parsed = z.array(blockSchema).min(1).safeParse(blocks);
      if (!parsed.success) throw invalid();
      return blocksToDoc(parsed.data as SimpleBlock[]);
    }
    case 'slug': {
      const slug = typeof value === 'string' ? slugify(value) : '';
      if (!slug) throw invalid();
      return slug;
    }
    default: {
      if (typeof value !== 'string' || !value.trim()) throw invalid();
      const limits: Partial<Record<RegenerableField, number>> = { title: 250, subtitle: 400, excerpt: 600, seoTitle: 100, metaDescription: 200, focusKeyword: 100, socialDescription: 300 };
      return value.trim().slice(0, limits[field] || 500);
    }
  }
}

export async function getAiStatus() {
  const since = new Date(Date.now() - 30 * 86400_000);
  const [summary] = await AIUsageLogModel.aggregate([
    { $match: { createdAt: { $gte: since } } },
    {
      $group: {
        _id: null,
        requests: { $sum: 1 },
        failures: { $sum: { $cond: ['$success', 0, 1] } },
        totalTokens: { $sum: '$totalTokens' },
      },
    },
  ]);
  return {
    configured: env.openRouterConfigured,
    model: env.OPENROUTER_MODEL,
    last30Days: summary ? { requests: summary.requests, failures: summary.failures, totalTokens: summary.totalTokens } : { requests: 0, failures: 0, totalTokens: 0 },
  };
}

/* ----------------------------------------------------------------------------
 * Translate an article (Hindi → English). Saved as an "ai_draft" translation that
 * is never shown publicly until an editor reviews it.
 * ------------------------------------------------------------------------- */

const translationOutputSchema = z.object({
  title: str(250).refine((v) => v.length >= 5, 'The AI did not return a headline'),
  subtitle: str(400),
  excerpt: str(600),
  body: z.preprocess((v) => {
    if (typeof v === 'string') return v.split(/\n{2,}/).map((text) => ({ type: 'paragraph', text }));
    return Array.isArray(v) ? v : [];
  }, z.array(blockSchema).min(1, 'The AI did not return the translated body')),
  seoTitle: str(100),
  metaDescription: str(200),
  socialDescription: str(300),
  notes: strList(20, 300),
});

const TRANSLATION_RULES = `
You translate Hindi news articles into clear, neutral news English for a human editor to review.
Strict rules:
1. Translate faithfully. Do not add, remove or embellish facts, names, numbers, dates or quotes.
2. Keep quotes as quotes and keep attribution ("according to", "police said").
3. Where the Hindi is ambiguous, translate literally and add "[VERIFY: what is unclear]" in the text and a line in "notes".
4. Keep any "[पुष्टि करें: …]" markers, translated as "[VERIFY: …]".
5. Reply with a single valid JSON object only, no markdown fences.
`.trim();

const TRANSLATION_SHAPE = `{
  "title": "English headline (60-90 characters)",
  "subtitle": "one sentence",
  "excerpt": "1-2 sentence summary (max 220 characters)",
  "body": [{ "type": "paragraph", "text": "..." }, { "type": "heading", "text": "..." }, { "type": "list", "items": ["..."] }],
  "seoTitle": "max 60 characters",
  "metaDescription": "140-160 characters",
  "socialDescription": "1-2 sentences",
  "notes": ["anything the editor should check"]
}`;

export async function translateArticle(articleId: string, actor: WorkflowActor) {
  if (!hasPermission(actor.permissions, 'articles.translate')) throw ApiError.forbidden();
  // Also enforces "reporters only see their own articles".
  await getArticleForAdmin(articleId, actor);
  const article = await ArticleModel.findById(articleId).select('+contentText');
  if (!article) throw ApiError.notFound('Article not found');
  if (article.status === 'archived') throw ApiError.conflict('An archived article cannot be translated', 'ARCHIVED');
  const text = article.contentText || '';
  if (text.length < 50) throw ApiError.badRequest('The Hindi article body must be at least 50 characters long to translate');

  const model = env.OPENROUTER_MODEL;
  const messages: ChatMessage[] = [
    { role: 'system', content: TRANSLATION_RULES },
    {
      role: 'user',
      content: [
        `Return JSON in exactly this shape:\n${TRANSLATION_SHAPE}`,
        `Hindi headline: ${article.title}`,
        article.subtitle ? `Hindi subtitle: ${article.subtitle}` : '',
        article.excerpt ? `Hindi summary: ${article.excerpt}` : '',
        `Hindi article body:\n${text.slice(0, 20000)}`,
      ].filter(Boolean).join('\n\n'),
    },
  ];
  let output: z.infer<typeof translationOutputSchema>;
  try {
    const result = await chatJson(messages, { temperature: 0.2, maxTokens: 5000 });
    output = parseOutput(translationOutputSchema, result.data);
    await logUsage({ user: actor.id, action: 'translate_article', model: result.model, article: articleId, usage: result.usage, durationMs: result.durationMs });
  } catch (error) {
    await logUsage({ user: actor.id, action: 'translate_article', model, article: articleId, error });
    throw error;
  }

  const doc = blocksToDoc(output.body as SimpleBlock[]);
  article.set('en', {
    title: output.title,
    subtitle: output.subtitle,
    excerpt: output.excerpt,
    content: doc,
    contentText: output.body.map((b) => b.text || (b.items || []).join(' ')).join('\n'),
    seoTitle: output.seoTitle,
    metaDescription: output.metaDescription,
    socialDescription: output.socialDescription,
    status: 'ai_draft',
    aiGenerated: true,
  });
  article.updatedBy = actor.id as any;
  await article.save();
  await recordHistory(article._id, 'translation_updated', actor, { note: 'AI translation (review pending)', meta: { notes: output.notes } });
  return { article: await getArticleForAdmin(articleId, actor), notes: output.notes };
}

export async function getAiUsageStats(days = 30) {
  const since = new Date(Date.now() - days * 86400_000);
  const [byAction, byUser, daily] = await Promise.all([
    AIUsageLogModel.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$action', requests: { $sum: 1 }, failures: { $sum: { $cond: ['$success', 0, 1] } }, tokens: { $sum: '$totalTokens' } } },
      { $sort: { requests: -1 } },
    ]),
    AIUsageLogModel.aggregate([
      { $match: { createdAt: { $gte: since }, user: { $exists: true } } },
      { $group: { _id: '$user', requests: { $sum: 1 }, tokens: { $sum: '$totalTokens' } } },
      { $sort: { requests: -1 } },
      { $limit: 20 },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user', pipeline: [{ $project: { name: 1 } }] } },
      { $project: { requests: 1, tokens: 1, name: { $ifNull: [{ $first: '$user.name' }, '—'] } } },
    ]),
    AIUsageLogModel.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } }, requests: { $sum: 1 }, tokens: { $sum: '$totalTokens' } } },
      { $sort: { _id: 1 } },
    ]),
  ]);
  return { days, byAction, byUser, daily };
}
