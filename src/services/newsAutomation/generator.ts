import { z } from 'zod';
import {
  AIUsageLogModel,
  AutomationSettingsModel,
  ArticleModel,
  CategoryModel,
  GENERATION_RIGHTS,
  NewsItemModel,
  NewsSourceModel,
  type AiProvider,
  type NewsItemDocument,
  type SourceRights,
} from '../../models';
import { ApiError } from '../../utils/ApiError';
import { logger } from '../../utils/logger';
import { blocksToDoc, type SimpleBlock } from '../../utils/richText';
import { slugify } from '../../utils/slug';
import { createArticle, updateArticle } from '../article.service';
import { recordHistory, type WorkflowActor } from '../publish.service';
import { generateJson, resolveProviderModel } from './aiProviders';
import { raiseAlert } from './alerts';
import { featuredImageAfterDraft } from './images';
import { nextFreeQuotaReset } from '../freeAi';
import { autoPublishAfterDraft, routineNoticeExemptionForCluster, type AutoPublishDecision } from './autoPublish';
import { checkClaims, type MaterialSource } from './factCheck';
import { suggestInternalLinks } from './internalLinks';
import { activeCategories, regionalCategoryFixFromDb } from './topics';
import { WORKER_ID } from './fetcher';
import { precheckCluster, SENSITIVE_TOPICS, type ClusterMember } from './sensitivity';
import { estimateCost, getAutomationSettings, istDayStart, priceFor, reserveGeneration } from './settings';

/**
 * Turns a collected story (cluster) into an editorial draft in the EXISTING Article model:
 * status "draft", aiGenerated, English version as an unreviewed "ai_draft". Generation itself never
 * publishes; afterwards autoPublish.ts decides (conservatively) whether an ordinary story may go live.
 */

const MAX_OUTPUT_TOKENS = 8000;
const MAX_ATTEMPTS = 3;
const ITEM_LOCK_MS = 10 * 60_000;
const TRANSIENT = new Set(['AI_TIMEOUT', 'AI_RATE_LIMITED', 'AI_UPSTREAM_ERROR', 'AI_NETWORK_ERROR', 'AI_EMPTY_RESPONSE', 'AI_INVALID_RESPONSE', 'AI_TRUNCATED']);
/** Provider-side failures after which the secondary provider (if configured) is tried. Limits and refusals never fall back. */
const FALLBACK_ON = new Set([...TRANSIENT, 'AI_AUTH_ERROR', 'AI_INSUFFICIENT_CREDITS', 'AI_MODEL_NOT_FOUND', 'AI_NOT_CONFIGURED', 'AI_BAD_REQUEST', 'AI_NO_PRICE', 'AI_PROVIDER_UNKNOWN']);
/** Statuses in which a generated article may still be overwritten by "Regenerate". */
const REGENERABLE_ARTICLE_STATUSES = ['draft', 'changes_requested', 'rejected'];

/** The worker acts as the newsroom desk, never as a person; history shows "AI News Automation". */
export const SYSTEM_ACTOR: WorkflowActor = { id: undefined as unknown as string, name: 'AI News Automation', permissions: ['articles.create', 'articles.edit_any', 'articles.view_all'] };

export const DRAFT_MARKER = 'KHAREELAAL_NEWS_AUTOMATION_DRAFT';

const SYSTEM_PROMPT = `${DRAFT_MARKER}
You are a senior desk editor at KHAREELAAL (खबरीलाल), a Hindi-first Indian news site. You prepare an article that is either checked by a human editor or, for ordinary low-risk news only, published after strict automated checks. Accuracy matters more than completeness.

Non-negotiable rules:
1. Use ONLY facts present in the numbered SOURCE MATERIAL and EDITOR NOTES. Never add facts from memory.
2. Never invent quotes, names, designations, numbers, dates, times, places or organisations. If a detail is not in the sources, leave it out. NEVER write placeholders such as "[पुष्टि करें …]" or "[VERIFY …]" in the article text: list what is missing only in "missingInformation". At most one short sentence may say that a detail was not stated; do not fill the article with what the sources do not say.
3. Attribute everything. Write "<source name> के अनुसार" / "according to <source name>". Never claim KHAREELAAL reported, witnessed or confirmed anything independently.
4. Keep confirmed facts, official claims and allegations clearly separate. Official statements: "सरकार/पुलिस ने कहा/बताया"; allegations: "आरोप है कि", "कथित तौर पर". Never present an allegation as fact.
5. Write original copy. Do not copy or translate another publisher's sentences; summarise the facts in your own structure and words.
6. Hindi: natural, fluent, human newsroom Hindi (Devanagari), short paragraphs, varied sentence openings, no filler ("आपको बता दें", "गौरतलब है कि" used repeatedly), no clickbait, no robotic repetition.
7. English: clear, neutral news English with the same facts, not a word-for-word translation of the Hindi.
8. Items marked "HEADLINE ONLY" may be used only to note that other outlets reported the story; take no facts from them beyond the headline, and do not reuse their wording.
9. If the material is too thin for a fair news story (fewer than two concrete, attributable facts), set sufficientInformation to false. Otherwise write at least 120 Hindi words using only what the sources say.
10. Headlines must be accurate and supported by the body: no exaggeration, no question-bait, no claims the sources do not make.
11. Hindi structure: a strong lead paragraph (who/what/where/when) as the introduction, then short paragraphs; add 1-3 sub-headings only if the story is long enough; end with a brief conclusion or "what next" only when the sources support it. Never open with stock phrases such as "आपको बता दें", "गौरतलब है", "जानकारी के मुताबिक" or "In today's fast-paced world".
12. Sensitivity: list EVERY sensitive topic that applies (politics/elections, crime, allegations, health or medical advice, finance or investment claims, communal/religious, national security, deaths/disasters/emergencies (disaster), court cases or legal accusations (legal), unverified viral claims (viral_claim)). When unsure, include it.
13. List every important factual claim (names, designations, numbers, dates, places, official statements, allegations) in "claims" with the numbers of the sources that support it. Each claim is checked automatically against the cited source's headline, summary and "Published:" date: every number, date and place in a claim (and in the article) must appear there. A statement you cannot support that way must not be in the article at all. Write a date as "<day> <month name> <year>".
15. Reply with one valid JSON object only. No markdown fences.`;

const OUTPUT_SHAPE = `{
  "hi": {
    "headline": "हिंदी शीर्षक (55-90 अक्षर)",
    "subtitle": "एक वाक्य का उप-शीर्षक",
    "summary": "1-2 वाक्य का सार (अधिकतम 220 अक्षर)",
    "body": [{ "type": "paragraph", "text": "..." }, { "type": "heading", "text": "..." }, { "type": "list", "items": ["..."] }],
    "seoTitle": "अधिकतम 60 अक्षर", "seoDescription": "140-160 अक्षर",
    "ogTitle": "सोशल शीर्षक", "ogDescription": "1-2 वाक्य"
  },
  "en": {
    "headline": "English headline", "subtitle": "one-sentence standfirst", "summary": "1-2 sentences",
    "body": [{ "type": "paragraph", "text": "..." }],
    "seoTitle": "max 60 chars", "seoDescription": "140-160 chars", "ogTitle": "...", "ogDescription": "..."
  },
  "categoryId": "id from the CATEGORIES list",
  "subcategoryId": "id of a child category from the list, or empty string",
  "focusKeyword": "मुख्य कीवर्ड",
  "slug": "english-lowercase-hyphenated-slug",
  "tags": ["4-8 tags"],
  "sensitivity": ["every one that applies, of: politics, elections, crime, communal, health, finance, allegations, national_security, disaster, legal, viral_claim"],
  "image": { "alt": "हिंदी alt text for a suitable newsroom image", "caption": "हिंदी कैप्शन (no facts beyond the article)", "brief": "what kind of image would fit, e.g. 'file photo of the district collectorate'", "searchTerms": "2-4 English keywords, e.g. 'Bhopal collectorate building'" },
  "sufficientInformation": true,
  "claims": [{ "text": "key factual claim in the draft", "type": "confirmed | official_claim | allegation", "sources": [1] }],
  "missingInformation": ["facts the editor must find"],
  "verificationNotes": ["what to check before publishing"]
}`;

/* ---------------- output validation ---------------- */

const str = (max: number) => z.preprocess((v) => (typeof v === 'string' ? v.trim().slice(0, max) : ''), z.string());
const strList = (maxItems: number, maxLen: number) =>
  z.preprocess((v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x: string) => x.trim().slice(0, maxLen)).slice(0, maxItems) : []), z.array(z.string()));
const blocks = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(/\n{2,}/).map((text) => ({ type: 'paragraph', text })) : Array.isArray(v) ? v : []),
  z
    .array(
      z.object({
        type: z.preprocess((v) => (['heading', 'paragraph', 'list', 'quote'].includes(String(v)) ? v : 'paragraph'), z.enum(['heading', 'paragraph', 'list', 'quote'])),
        text: z.string().optional(),
        items: z.array(z.string()).optional(),
      }),
    )
    .min(1, 'The AI did not return an article body'),
);
const langBlock = (headlineMin: number) =>
  z.object({
    headline: str(250).refine((v) => v.length >= headlineMin, 'The AI did not return a headline'),
    subtitle: str(400).optional(),
    summary: str(600),
    body: blocks,
    seoTitle: str(100),
    seoDescription: str(200),
    ogTitle: str(120),
    ogDescription: str(300),
  });
const outputSchema = z.object({
  hi: langBlock(5),
  en: langBlock(5),
  categoryId: str(40),
  subcategoryId: str(40),
  focusKeyword: str(100),
  slug: str(120),
  tags: strList(8, 60),
  sensitivity: strList(11, 20),
  sufficientInformation: z.preprocess((v) => v !== false && v !== 'false', z.boolean()),
  claims: z.preprocess(
    (v) => (Array.isArray(v) ? v.slice(0, 30) : []),
    z.array(z.object({ text: str(400), type: str(30), sources: z.preprocess((s) => (Array.isArray(s) ? s.map(Number).filter(Number.isInteger) : []), z.array(z.number())) })),
  ),
  missingInformation: strList(20, 300),
  verificationNotes: strList(20, 300),
  image: z.preprocess((v) => (v && typeof v === 'object' ? v : {}), z.object({ alt: str(300), caption: str(500), brief: str(300), searchTerms: str(120) })),
});
type DraftOutput = z.infer<typeof outputSchema>;

/* ---------------- claiming (one worker per item) ---------------- */

/**
 * Atomically claims the next queued item whose retry time has come (or one whose worker died).
 * Order: stories an editor asked for first (oldest request first), then the automatic queue by priority
 * (breaking > trending > local > rest; see hardBlocks.queueRank), newest first within a group.
 */
export async function claimNextQueued(): Promise<NewsItemDocument | null> {
  const now = new Date();
  const due: Record<string, any> = { status: 'queued', $or: [{ nextAttemptAt: { $exists: false } }, { nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] };
  const claim: Record<string, any> = { $set: { status: 'generating', lockedBy: WORKER_ID, lockedAt: now }, $inc: { attempts: 1 } };
  const stale = await NewsItemModel.findOneAndUpdate({ status: 'generating', lockedAt: { $lte: new Date(now.getTime() - ITEM_LOCK_MS) } }, claim, { sort: { lockedAt: 1 }, new: true });
  if (stale) return stale;
  const requested = await NewsItemModel.findOneAndUpdate({ ...due, requestedBy: { $exists: true, $ne: null } }, claim, { sort: { updatedAt: 1 }, new: true });
  if (requested) return requested;
  return NewsItemModel.findOneAndUpdate(due, claim, { sort: { queueRank: -1, sourcePublishedAt: -1, createdAt: -1 }, new: true });
}

export async function queueItem(itemId: string, opts: { requestedBy?: string; editorNotes?: string; regenerate?: boolean } = {}) {
  const item = await NewsItemModel.findById(itemId);
  if (!item) throw ApiError.notFound('Story not found');
  if (!item.isClusterLeader) throw ApiError.conflict('This story is a duplicate. Generate the draft from the original story, or mark it as "not a duplicate" first.', 'DUPLICATE_STORY');
  if (item.article && !opts.regenerate) throw ApiError.conflict('A draft already exists for this story. Use "Regenerate".', 'DRAFT_EXISTS');
  // "queued" too: an editor may ask for a story waiting on the daily limit / free quota to be drafted now.
  const allowedFrom = opts.regenerate ? ['generated', 'needs_research', 'failed'] : ['new', 'failed', 'needs_research', 'queued'];
  if (!allowedFrom.includes(item.status)) throw ApiError.conflict(`A story in status "${item.status}" cannot be queued for ${opts.regenerate ? 'regeneration' : 'generation'}`, 'INVALID_TRANSITION');
  if (opts.regenerate && item.article) {
    const article = await ArticleModel.findById(item.article).select('status').lean();
    if (article && !REGENERABLE_ARTICLE_STATUSES.includes(article.status)) {
      throw ApiError.conflict('The draft is already in review or approved; regenerating would overwrite reviewed work. Edit it instead.', 'NOT_REGENERABLE');
    }
  }
  const set: Record<string, unknown> = { status: 'queued', lastError: '', attempts: 0, nextAttemptAt: null };
  if (opts.requestedBy) set.requestedBy = opts.requestedBy;
  if (opts.editorNotes !== undefined) set.editorNotes = opts.editorNotes;
  // Conditional update: a concurrent request cannot queue it twice or steal it mid-generation.
  const updated = await NewsItemModel.findOneAndUpdate({ _id: item._id, status: item.status }, { $set: set }, { new: true });
  if (!updated) throw ApiError.conflict('The story changed meanwhile. Refresh and try again.', 'CONFLICT');
  return updated;
}

async function finish(item: NewsItemDocument, set: Record<string, unknown>) {
  await NewsItemModel.updateOne({ _id: item._id, lockedBy: WORKER_ID }, { $set: set, $unset: { lockedBy: '', lockedAt: '' } });
}

/* ---------------- generation ---------------- */

function sourceLabel(rights: SourceRights) {
  return rights === 'official_public' ? 'OFFICIAL / PUBLIC INFORMATION' : rights === 'licensed' ? 'LICENSED SOURCE' : 'HEADLINE ONLY';
}

async function categoryChoices() {
  const cats = await CategoryModel.find({ isActive: true }).select('name englishName parent isDistrict').lean();
  const names = new Map(cats.map((c) => [String(c._id), c.name]));
  return cats.map((c) => ({ id: String(c._id), name: c.name, englishName: c.englishName || '', parentId: c.parent ? String(c.parent) : '', parentName: c.parent ? names.get(String(c.parent)) || '' : '' }));
}

function plainBlocksText(b: { text?: string; items?: string[] }[]) {
  return b.map((x) => x.text || (x.items || []).join(' ')).join('\n');
}

export type GenerationOutcome = 'generated' | 'needs_research' | 'failed' | 'requeued' | 'skipped';

/**
 * Processes one claimed item end-to-end, then (for a complete draft) runs the automatic-publishing
 * evaluation. Never throws: the outcome is written to the item and the article.
 */
export async function processClaimedItem(item: NewsItemDocument): Promise<{ outcome: GenerationOutcome; autoPublish: AutoPublishDecision | null }> {
  const outcome = await generateClaimedItem(item);
  if (outcome !== 'generated') return { outcome, autoPublish: null };
  const fresh = await NewsItemModel.findById(item._id).select('article').lean();
  // Featured image (licensed photo / AI illustration) when enabled. Never throws; with no safe image the slot stays empty.
  if (fresh?.article) await featuredImageAfterDraft(String(fresh.article));
  const autoPublish = fresh?.article ? await autoPublishAfterDraft(String(fresh.article)) : null;
  return { outcome, autoPublish };
}

async function generateClaimedItem(item: NewsItemDocument): Promise<GenerationOutcome> {
  const settings = await getAutomationSettings();
  if (!settings.aiGenerationEnabled) {
    await finish(item, { status: 'queued', nextAttemptAt: new Date(Date.now() + 15 * 60_000), lastError: 'AI generation is switched off in AI News Automation settings', attempts: Math.max(0, item.attempts - 1) });
    return 'skipped';
  }

  const members = await NewsItemModel.find({ cluster: item.cluster || item._id }).sort({ isClusterLeader: -1, createdAt: 1 }).lean();
  // Never two articles for one story: if any item of the cluster already has a different article, stop.
  const other = members.find((m) => m.article && String(m._id) !== String(item._id));
  if (other) {
    await finish(item, { status: 'duplicate', duplicateOf: other._id, lastError: 'Another story in this cluster already has a draft' });
    return 'skipped';
  }

  const usable = members.filter((m) => (GENERATION_RIGHTS as string[]).includes(m.rightsMode));
  const headlineOnly = members.filter((m) => m.rightsMode === 'metadata_only');
  const editorNotes = (item.editorNotes || '').trim();
  const precheck = precheckCluster(members.filter((m) => m.rightsMode !== 'permission_pending').map((m): ClusterMember => ({ sourceName: m.sourceName, source: String(m.source), trustLevel: m.trustLevel, rightsMode: m.rightsMode, title: m.title, description: m.description })));
  const verification = { ...precheck, checkedAt: new Date() };

  if (!usable.length && editorNotes.length < 80) {
    await finish(item, {
      status: 'needs_research',
      verification: { ...verification, status: 'needs_research', notes: [...precheck.notes, 'No source in this story has usage rights (licensed or official). Add verified facts in the editor notes (at least 80 characters) or wait for an official/licensed source.'] },
      lastError: 'Insufficient usable source information — needs research',
    });
    return 'needs_research';
  }

  // Numbered material. Only rights-cleared text is offered as a source of facts.
  const numbered = [...usable, ...headlineOnly];
  const material = numbered
    .map((m, i) =>
      [
        `[${i + 1}] ${m.sourceName} — ${sourceLabel(m.rightsMode as SourceRights)}${m.trustLevel === 'official' ? ' (official)' : ''}`,
        `Headline: ${m.title}`,
        m.sourcePublishedAt ? `Published: ${new Date(m.sourcePublishedAt).toISOString()}` : '',
        (GENERATION_RIGHTS as string[]).includes(m.rightsMode) && m.description ? `Summary: ${m.description}` : '',
        `URL: ${m.url}`,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
  const categories = await categoryChoices();
  const placeHints = [...new Set(members.flatMap((m) => m.locations || []))];
  const userPrompt = [
    `SOURCE MATERIAL:\n${material}`,
    editorNotes ? `EDITOR NOTES (verified by the newsroom; may be used as facts):\n${editorNotes}` : '',
    `AUTOMATED PRE-CHECK (do not overstate it): ${precheck.notes.join(' ')} ${precheck.conflicts.join(' ')}`,
    placeHints.length ? `PLACES DETECTED IN THE HEADLINES: ${placeHints.join(', ')} (prefer the matching district/state category if one exists)` : '',
    `CATEGORIES (use the ids exactly):\n${categories.map((c) => `${c.id} | ${c.name}${c.englishName ? ` / ${c.englishName}` : ''}${c.parentId ? ` | child of ${c.parentId} (${c.parentName})` : ''}`).join('\n')}`,
    `Write a Hindi article of AT LEAST 120 words (up to 500) and an English version of 100-400 words. Reach 120 Hindi words with sourced facts and context that is in the material (who, what, where, when, background the source gives, attribution); never with invented facts, opinion or filler. Return JSON in exactly this shape:\n${OUTPUT_SHAPE}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  // Provider chain: the primary, and the secondary ONLY if the primary fails (never both by default).
  const chain: { provider: AiProvider; model: string }[] = [{ provider: settings.aiProvider as AiProvider, model: settings.aiModel || '' }];
  if (settings.fallbackProvider) chain.push({ provider: settings.fallbackProvider as AiProvider, model: settings.fallbackModel || '' });

  let output: DraftOutput | null = null;
  let result: Awaited<ReturnType<typeof generateJson>> | null = null;
  let provider: AiProvider = chain[0].provider;
  let price: NonNullable<ReturnType<typeof priceFor>> | null = null;
  let fallbackUsed = false;
  const failures: string[] = [];
  let lastCode = 'UNKNOWN';
  let lastMessage = '';
  for (let step = 0; step < chain.length && !output; step += 1) {
    const isFallback = step > 0;
    let model = '';
    try {
      ({ provider, model } = resolveProviderModel(chain[step].provider, chain[step].model));
      price = priceFor(settings, provider, model);
      if (!price) throw new ApiError(400, `No price is configured for ${provider} / ${model}. Add it under AI News Automation → Settings → Model prices so the budget can be enforced.`, 'AI_NO_PRICE');
    } catch (err) {
      lastCode = err instanceof ApiError ? err.code : 'UNKNOWN';
      lastMessage = (err as Error).message;
      failures.push(`${chain[step].provider}: ${lastMessage}`);
      continue;
    }

    const worstCase = estimateCost(price, Math.ceil((SYSTEM_PROMPT.length + userPrompt.length) / 2.5), MAX_OUTPUT_TOKENS);
    try {
      await reserveGeneration(settings, worstCase);
    } catch (err) {
      // Limits are global: never "work around" a limit by switching provider. The story is kept and drafted
      // after the next IST midnight (the attempt is not counted): a limit is a pause, not a failure.
      const message = (err as Error).message;
      const tomorrow = new Date(istDayStart().getTime() + 86_400_000 + 5 * 60_000);
      await finish(item, { status: 'queued', nextAttemptAt: tomorrow, attempts: Math.max(0, item.attempts - 1), lastError: `${message} Kept in the queue; drafting resumes after ${tomorrow.toISOString()}.` });
      void raiseAlert('limit', 'AI drafting paused: daily limit reached', message);
      return 'requeued';
    }

    try {
      result = await generateJson(provider, model, SYSTEM_PROMPT, userPrompt, MAX_OUTPUT_TOKENS);
      const parsed = outputSchema.safeParse(result.data);
      if (!parsed.success) throw new ApiError(502, `The AI response is incomplete: ${parsed.error.issues[0]?.message || 'invalid structure'}`, 'AI_INVALID_RESPONSE');
      output = parsed.data;
      fallbackUsed = isFallback;
    } catch (err) {
      lastCode = err instanceof ApiError ? err.code : 'UNKNOWN';
      lastMessage = err instanceof Error ? err.message.slice(0, 500) : 'Unknown error';
      failures.push(`${provider}: ${lastMessage}`);
      await AIUsageLogModel.create({ user: item.requestedBy, action: 'news_draft', model, provider, success: false, errorCode: lastCode, errorMessage: lastMessage, newsItem: item._id, costSource: '' }).catch(() => undefined);
      result = null;
      if (!FALLBACK_ON.has(lastCode)) break;
    }
  }

  if (!output || !result || !price) {
    // Free allowance used up: pause drafting until the reset; the story keeps its place (attempt not counted).
    if (lastCode === 'AI_FREE_QUOTA_EXHAUSTED') {
      const until = nextFreeQuotaReset();
      await AutomationSettingsModel.updateOne({ key: 'news' }, { $set: { aiQuotaPausedUntil: until, aiQuotaPausedReason: lastMessage.slice(0, 300) } });
      await finish(item, { status: 'queued', nextAttemptAt: until, attempts: Math.max(0, item.attempts - 1), lastError: `Free AI allowance used up; drafting resumes after ${until.toISOString()}.` });
      void raiseAlert('ai-free-quota', 'Free AI allowance used up', `Drafting is paused until ${until.toISOString()} (UTC). Discovered stories are kept and drafted afterwards. No paid model is used.`);
      return 'requeued';
    }
    const transient = TRANSIENT.has(lastCode) && item.attempts < MAX_ATTEMPTS;
    const summary = failures.join(' | ').slice(0, 900) || lastMessage;
    await finish(
      item,
      transient
        ? { status: 'queued', lastError: `Attempt ${item.attempts} failed: ${summary}. Retrying automatically.`, nextAttemptAt: new Date(Date.now() + 2 ** item.attempts * 60_000) }
        : { status: 'failed', lastError: summary },
    );
    if (!transient) void raiseAlert(`provider:${lastCode}`, 'AI draft generation failed', summary);
    return transient ? 'requeued' : 'failed';
  }

  const costUsd = result.providerCostUsd ?? estimateCost(priceFor(settings, provider, result.model) || price, result.usage.promptTokens, result.usage.completionTokens);
  const costSource = result.providerCostUsd !== undefined ? 'provider' : 'estimated';

  // Fact check: claims against the cited source information (never marks anything "verified").
  const aiSensitivity = output.sensitivity.filter((s): s is (typeof SENSITIVE_TOPICS)[number] => (SENSITIVE_TOPICS as readonly string[]).includes(s));
  const sensitivity = [...new Set([...members.flatMap((m) => m.sensitivity || []), ...aiSensitivity])];
  // The full list is stored (audit). For the fact-check status only, an AI-only "politics" label on a routine
  // public notice from an approved official source is set aside (same rule as auto-publishing). Unsupported
  // claims, missing information or any other sensitive topic still mean "needs review".
  let reviewSensitivity = sensitivity;
  if (sensitivity.includes('politics')) {
    const draftText = [output.hi.headline, output.hi.subtitle, output.hi.summary, plainBlocksText(output.hi.body as SimpleBlock[]), output.en.headline, output.en.summary, plainBlocksText(output.en.body as SimpleBlock[])].join('\n');
    const exemption = await routineNoticeExemptionForCluster(members, draftText);
    if (exemption.exempt) reviewSensitivity = sensitivity.filter((s) => s !== 'politics');
  }
  const materialSources: MaterialSource[] = numbered.map((m) => ({
    name: m.sourceName,
    usable: (GENERATION_RIGHTS as string[]).includes(m.rightsMode),
    text: `${m.title}\n${(GENERATION_RIGHTS as string[]).includes(m.rightsMode) ? m.description || '' : ''}`,
    publishedAt: m.sourcePublishedAt || null,
  }));
  const factCheck = checkClaims({
    claims: output.claims,
    material: materialSources,
    editorNotes,
    categories: await activeCategories(),
    sourcesConflict: precheck.status === 'conflicting',
    sufficientInformation: output.sufficientInformation,
    sensitivity: reviewSensitivity,
  });
  const claimNotes = factCheck.claims
    .filter((c) => c.check !== 'supported' || c.type === 'allegation')
    .map((c) => `${c.check === 'unsupported' ? 'UNSUPPORTED' : c.check === 'conflict' ? 'CONFLICT' : c.type === 'allegation' ? 'Allegation — keep attributed' : 'CHECK'}: "${c.text}" — ${c.detail}`);
  const verificationStatus = factCheck.status;
  const requiresEditorVerification = verificationStatus !== 'partially_verified' || sensitivity.length > 0 || precheck.status !== 'official_source' || factCheck.claims.some((c) => c.check !== 'supported');
  const verificationNotes = [
    ...precheck.notes,
    ...precheck.conflicts,
    ...factCheck.notes,
    ...output.missingInformation.map((m) => `Missing: ${m}`),
    ...claimNotes,
    ...output.verificationNotes.map((v) => `AI note: ${v}`),
    ...(fallbackUsed ? [`Generated by the fallback provider (${provider}) after the primary failed: ${failures.join(' | ').slice(0, 200)}`] : []),
  ].slice(0, 60);

  // Category: the AI's choice only if it exists; else the story's detected category; else the source default; else the first nav category.
  const byId = new Map(categories.map((c) => [c.id, c]));
  const sourceDoc = await NewsSourceModel.findById(item.source).select('defaultCategory').lean();
  const suggested = item.suggestedCategory ? String(item.suggestedCategory) : '';
  let categoryId = byId.has(output.subcategoryId)
    ? output.subcategoryId
    : byId.has(output.categoryId)
      ? output.categoryId
      : byId.has(suggested)
        ? suggested
        : sourceDoc?.defaultCategory
          ? String(sourceDoc.defaultCategory)
          : '';
  if (!categoryId) {
    const first = await CategoryModel.findOne({ isActive: true, showInNav: true }).sort({ navOrder: 1 }).select('_id').lean();
    categoryId = first ? String(first._id) : '';
  }
  if (!categoryId) {
    await finish(item, { status: 'failed', lastError: 'No category is available. Create a category first.' });
    return 'failed';
  }
  // Geography guard: national / other-state / international stories are not filed under Madhya Pradesh.
  const sourceScope = (await NewsSourceModel.findById(item.source).select('scope').lean())?.scope;
  const geo = await regionalCategoryFixFromDb(categoryId, {
    text: [...members.map((m) => `${m.title} ${m.description || ''}`), output.hi.headline, output.hi.summary, output.en.headline, output.en.summary].join(' \n '),
    scope: sourceScope,
    suggested,
  });
  if (geo.note) {
    categoryId = geo.categoryId;
    verificationNotes.push(geo.note);
  }

  const slugBase = slugify(output.slug);
  const references = numbered.map((m) => ({ title: `${m.sourceName}: ${m.title}`.slice(0, 300), url: m.url }));
  const hiBody = output.hi.body as SimpleBlock[];
  const enBody = output.en.body as SimpleBlock[];
  const input = {
    title: output.hi.headline,
    subtitle: output.hi.subtitle || '',
    excerpt: output.hi.summary,
    slug: /^[a-z0-9-]+$/.test(slugBase) && slugBase.length > 3 ? slugBase : slugify(output.en.headline),
    content: blocksToDoc(hiBody),
    category: categoryId,
    tags: output.tags,
    seoTitle: output.hi.seoTitle,
    metaDescription: output.hi.seoDescription,
    focusKeyword: output.focusKeyword,
    socialTitle: output.hi.ogTitle,
    socialDescription: output.hi.ogDescription,
    sourceReferences: references,
    location: (placeHints[0] || '').slice(0, 100),
    en: {
      title: output.en.headline,
      subtitle: output.en.subtitle || '',
      excerpt: output.en.summary,
      content: blocksToDoc(enBody),
      seoTitle: output.en.seoTitle,
      metaDescription: output.en.seoDescription,
      socialTitle: output.en.ogTitle,
      socialDescription: output.en.ogDescription,
    },
  };
  const internalLinks = await suggestInternalLinks({ excludeId: item.article ? String(item.article) : undefined, categoryId, focusKeyword: output.focusKeyword, tags: output.tags, headline: output.hi.headline });
  const aiMeta = {
    model: result.model,
    provider,
    topic: item.title.slice(0, 500),
    generatedAt: new Date(),
    alternativeHeadlines: [],
    verificationNotes,
    newsItem: item._id,
    verificationStatus,
    sourceCoverage: precheck.status,
    claims: factCheck.claims,
    sensitivity,
    requiresEditorVerification,
    internalLinks,
    imageSuggestion: output.image,
    fallbackUsed,
    estimatedCostUsd: Math.round(costUsd * 1e6) / 1e6,
  };
  const actor: WorkflowActor = item.requestedBy ? { ...SYSTEM_ACTOR, id: String(item.requestedBy) } : SYSTEM_ACTOR;

  let articleId: string;
  try {
    if (item.article) {
      const existing = await ArticleModel.findById(item.article).select('status').lean();
      if (!existing || !REGENERABLE_ARTICLE_STATUSES.includes(existing.status)) throw new ApiError(409, 'The draft is no longer editable by regeneration', 'NOT_REGENERABLE');
      await updateArticle(String(item.article), input, actor);
      articleId = String(item.article);
      await ArticleModel.updateOne({ _id: articleId }, { $set: { ai: { ...aiMeta }, aiGenerated: true, status: 'draft' } });
      await recordHistory(articleId, 'ai_generated', actor, { note: 'Draft regenerated by AI News Automation' });
    } else {
      const article = await createArticle(input, actor, { aiGenerated: true, ai: aiMeta });
      articleId = String(article._id);
    }
    // The English version is an unreviewed AI draft: never shown on /en until an editor reviews it.
    await ArticleModel.updateOne({ _id: articleId }, { $set: { 'en.status': 'ai_draft', 'en.aiGenerated': true, 'en.contentText': plainBlocksText(enBody) } });
  } catch (err) {
    logger.error(`News automation: saving the draft for item ${item._id} failed`, err);
    await AIUsageLogModel.create({ user: item.requestedBy, action: 'news_draft', model: result.model, provider, ...result.usage, durationMs: result.durationMs, success: false, errorCode: 'SAVE_FAILED', errorMessage: (err as Error).message.slice(0, 500), costUsd, costSource, newsItem: item._id }).catch(() => undefined);
    await finish(item, { status: 'failed', lastError: `The draft could not be saved: ${(err as Error).message}` });
    return 'failed';
  }

  await AIUsageLogModel.create({
    user: item.requestedBy,
    article: articleId,
    action: 'news_draft',
    model: result.model,
    provider,
    ...result.usage,
    durationMs: result.durationMs,
    success: true,
    costUsd,
    costSource,
    newsItem: item._id,
  }).catch(() => undefined);

  const status = output.sufficientInformation ? 'generated' : 'needs_research';
  await finish(item, {
    status,
    article: articleId,
    sensitivity,
    verification: { ...verification, notes: verificationNotes.slice(0, 30) },
    generatedAt: new Date(),
    lastError: '',
  });
  return status;
}
