import { Types } from 'mongoose';
import { ArticleModel, AutomationCounterModel, CategoryModel, GENERATION_RIGHTS, NewsItemModel, NewsSourceModel } from '../../models';
import { logger } from '../../utils/logger';
import { docToPlainText, type RichDoc } from '../../utils/richText';
import { notifyPermission } from '../notification.service';
import { recordHistory } from '../publish.service';
import { onArticlePublished } from '../social/social.service';
import { normalizeTitle, titleSimilarity } from './dedupe';
import { detectSensitivity, routinePublicNoticeExemption, SENSITIVE_TOPICS } from './sensitivity';
import { getAutomationSettings, istDay, type AutomationSettingsDoc } from './settings';

/**
 * Automatic website publishing of ordinary, low-risk AI News Automation drafts.
 *
 * Runs once, right after a draft has been generated. Every rule below must pass; one failure keeps
 * the article as a draft for an editor. Nothing here verifies that a story is TRUE: the checks are
 * conservative machine rules (rights-cleared sources, claims matched to the source text, no sensitive
 * topic, quality and originality). They decide only whether a human can be skipped for an ordinary story.
 *
 * Sensitive topics (politics, elections, crime, allegations, health, finance, communal/religious,
 * national security, deaths/disasters/emergencies, legal, viral claims), conflicting or thin sourcing
 * ALWAYS go to an editor. No setting can change that.
 *
 * Decisions:
 *   published         all checks passed, auto-publishing ON, manual approval OFF → live on the website
 *   ready             all checks passed, but manual approval mode is ON (or the daily cap is reached)
 *   off               all checks passed, but auto-publishing is switched OFF (dry run, shown to editors)
 *   held              a policy or evidence rule failed → an editor must review it
 *   quality_rejected  a quality / originality / duplicate rule failed → stays a draft for an editor
 */

export type AutoPublishDecision = 'published' | 'ready' | 'off' | 'held' | 'quality_rejected';
type CheckGroup = 'policy' | 'evidence' | 'quality';

export interface AutoPublishCheck {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
  group: CheckGroup;
}

const AUTOMATION_ACTOR = { name: 'AI News Automation' };
/** Beats that are always treated as sensitive (developing / high-risk coverage). */
const SENSITIVE_BEATS = ['politics', 'crime', 'health', 'breaking'];
const MARKER = /\[(पुष्टि करें|पुष्टि आवश्यक|VERIFY)[^\]]*\]/i;
const MIN_HI_WORDS = 150;
const MIN_EN_WORDS = 100;
/** A run of this many consecutive words shared with a source's text counts as copied wording. */
const COPY_NGRAM = 8;
const HEADLINE_COPY_SIMILARITY = 0.85;

function words(text: string): string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966))
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

/** First run of COPY_NGRAM words that appears in both texts (or ''). */
export function sharedRun(text: string, sources: string[]): string {
  const grams = new Set<string>();
  for (const s of sources) {
    const w = words(s);
    for (let i = 0; i + COPY_NGRAM <= w.length; i += 1) grams.add(w.slice(i, i + COPY_NGRAM).join(' '));
  }
  if (!grams.size) return '';
  const w = words(text);
  for (let i = 0; i + COPY_NGRAM <= w.length; i += 1) {
    const g = w.slice(i, i + COPY_NGRAM).join(' ');
    if (grams.has(g)) return g;
  }
  return '';
}

function paragraphs(doc: unknown): string[] {
  const out: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'paragraph' || node.type === 'heading') {
      const t = docToPlainText({ type: 'doc', content: [node] } as RichDoc).trim();
      if (t) out.push(t);
      return;
    }
    for (const c of node.content || []) walk(c);
  };
  walk(doc);
  return out;
}

function check(group: CheckGroup, key: string, label: string, passed: boolean, detail: string): AutoPublishCheck {
  return { group, key, label, passed, detail };
}

/**
 * Routine-notice exemption for a story cluster (see sensitivity.ts): looks up the sources' catalog keys.
 * Used at draft time (fact-check status) and here (auto-publishing policy), so both apply the same rule.
 */
export async function routineNoticeExemptionForCluster(
  members: { source: unknown; rightsMode: string; title: string; description?: string | null }[],
  articleText: string,
): Promise<{ exempt: boolean; reason: string }> {
  if (!members.length) return { exempt: false, reason: 'No source story.' };
  const sourceIds = [...new Set(members.map((m) => String(m.source)))];
  const sourceDocs = await NewsSourceModel.find({ _id: { $in: sourceIds } }).select('catalogKey').lean();
  const keyById = new Map(sourceDocs.map((s) => [String(s._id), (s as { catalogKey?: string }).catalogKey || '']));
  return routinePublicNoticeExemption({
    sources: members.map((m) => ({ catalogKey: keyById.get(String(m.source)), rightsMode: m.rightsMode, title: m.title, description: m.description || '' })),
    articleText,
  });
}

/** Pure evaluation of every rule. Exported for tests and for a future "re-check" action. */
export async function evaluateArticle(articleId: string, settings: AutomationSettingsDoc) {
  const article = await ArticleModel.findById(articleId).select('+contentText +en.contentText').lean();
  if (!article || !article.ai?.newsItem) return null;
  const item = await NewsItemModel.findById(article.ai.newsItem).lean();
  const members = item ? await NewsItemModel.find({ cluster: item.cluster || item._id }).lean() : [];
  const category = await CategoryModel.findById(article.category).select('name englishName parent').lean();
  const parent = category?.parent ? await CategoryModel.findById(category.parent).select('name englishName').lean() : null;

  const hiText = [article.title, article.subtitle, article.excerpt, docToPlainText(article.content as RichDoc)].join('\n');
  const en = (article.en || {}) as { title?: string; excerpt?: string; content?: unknown };
  const enText = [en.title, en.excerpt, en.content ? docToPlainText(en.content as RichDoc) : ''].join('\n');
  const claims = (article.ai.claims || []) as { text?: string; type?: string; check?: string }[];
  const checks: AutoPublishCheck[] = [];

  /* ---- policy: what may never be published without a human ---- */
  const sensitive = new Set<string>([
    ...((article.ai.sensitivity || []) as string[]),
    ...((item?.sensitivity || []) as string[]),
    ...detectSensitivity(`${hiText}\n${enText}`),
    ...detectSensitivity([category?.name, category?.englishName, parent?.name, parent?.englishName].filter(Boolean).join(' | ')),
  ]);
  // A "politics" label that only the AI gave (the keyword screen found none) may be set aside for a routine
  // public notice from an approved official source. Every other topic and the politics beat still count.
  let exemptionNote = '';
  if (sensitive.has('politics') && members.length) {
    const categoryText = [category?.name, category?.englishName, parent?.name, parent?.englishName].filter(Boolean).join(' | ');
    const exemption = await routineNoticeExemptionForCluster(members, `${hiText}\n${enText}\n${categoryText}`);
    if (exemption.exempt) {
      sensitive.delete('politics');
      exemptionNote = ` AI-only "politics" label set aside: ${exemption.reason}`;
    }
  }
  const beats = [...new Set(members.flatMap((m) => (m.topics || []) as string[]))].filter((t) => SENSITIVE_BEATS.includes(t));
  checks.push(
    check(
      'policy',
      'not_sensitive',
      'Not a sensitive topic',
      sensitive.size === 0 && beats.length === 0,
      (sensitive.size || beats.length
        ? `Sensitive: ${[...sensitive, ...beats.map((b) => `${b} beat`)].join(', ')}. Sensitive news always needs an editor.`
        : `No sensitive topic detected (${SENSITIVE_TOPICS.length} topics screened).`) + exemptionNote,
    ),
  );
  const allegations = claims.filter((c) => /alleg/i.test(c.type || ''));
  checks.push(check('policy', 'no_allegations', 'No allegations', allegations.length === 0, allegations.length ? `${allegations.length} claim(s) are allegations.` : 'No claim is an allegation.'));
  const allowed = new Set(((settings.autoPublishCategories || []) as unknown[]).map(String));
  const inCategory = allowed.has(String(article.category)) || (category?.parent ? allowed.has(String(category.parent)) : false);
  checks.push(
    check(
      'policy',
      'category_allowed',
      'Category allowed for auto-publishing',
      inCategory,
      !allowed.size ? 'No category is enabled for auto-publishing yet (Automation Settings).' : inCategory ? `${category?.name || 'Category'} is allowed.` : `${category?.name || 'This category'} is not in the auto-publishing list.`,
    ),
  );
  checks.push(check('policy', 'not_test_data', 'Not test data', (article as { isTestData?: boolean }).isTestData !== true, 'Development test data is never published.'));

  /* ---- evidence: sources and the automated claim check ---- */
  const usable = members.filter((m) => (GENERATION_RIGHTS as string[]).includes(m.rightsMode));
  const usableSources = new Set(usable.map((m) => String(m.source))).size;
  const official = usable.some((m) => m.trustLevel === 'official' || m.rightsMode === 'official_public');
  const enoughSources = usableSources >= settings.autoPublishMinSources || (settings.autoPublishAllowSingleOfficial && official);
  checks.push(
    check(
      'evidence',
      'source_evidence',
      'Minimum source evidence',
      enoughSources,
      `${usableSources} rights-cleared source(s)${official ? ', including an official source' : ''}; required: ${settings.autoPublishMinSources}${settings.autoPublishAllowSingleOfficial ? ' (or one official source)' : ''}.`,
    ),
  );
  const conflicts = ((item?.verification?.conflicts || []) as string[]).length;
  const conflicting = conflicts > 0 || article.ai.sourceCoverage === 'conflicting' || article.ai.verificationStatus === 'conflicting';
  checks.push(check('evidence', 'no_conflicts', 'Sources do not conflict', !conflicting, conflicting ? 'The sources disagree (automated check).' : 'No disagreement found between the sources.'));
  const supported = claims.filter((c) => c.check === 'supported').length;
  const notSupported = claims.filter((c) => c.check !== 'supported').length;
  checks.push(
    check(
      'evidence',
      'claims_supported',
      'Every claim matches the cited sources',
      claims.length > 0 && notSupported === 0 && article.ai.verificationStatus === 'partially_verified',
      `${supported} of ${claims.length} claim(s) matched the cited source text; status "${article.ai.verificationStatus || 'not_checked'}". This is an automated match, not a verification.`,
    ),
  );
  checks.push(check('evidence', 'min_claims', 'Enough checkable facts', supported >= settings.autoPublishMinClaims, `${supported} matched claim(s); required: ${settings.autoPublishMinClaims}.`));
  const missing = ((article.ai.verificationNotes || []) as string[]).filter((n) => n.startsWith('Missing:'));
  const sufficient = item?.status === 'generated' && missing.length === 0;
  checks.push(check('evidence', 'sufficient_information', 'No missing information', sufficient, sufficient ? 'The draft reports no missing facts.' : missing.length ? `${missing.length} fact(s) flagged as missing.` : 'The story needs research.'));

  /* ---- quality, originality, duplicates ---- */
  const markers = MARKER.test(hiText) || MARKER.test(enText);
  checks.push(check('quality', 'no_verify_markers', 'No [VERIFY] markers', !markers, markers ? 'The text still contains [पुष्टि करें]/[VERIFY] markers.' : 'No open verification markers.'));
  const hiWords = words(docToPlainText(article.content as RichDoc)).length;
  const enWords = en.content ? words(docToPlainText(en.content as RichDoc)).length : 0;
  const lengthOk = hiWords >= MIN_HI_WORDS && (!settings.autoPublishEnglish || enWords >= MIN_EN_WORDS);
  checks.push(check('quality', 'length', 'Article length', lengthOk, `Hindi ${hiWords} words (min ${MIN_HI_WORDS})${settings.autoPublishEnglish ? `, English ${enWords} words (min ${MIN_EN_WORDS})` : ''}.`));
  const headlineOk = article.title.length >= 20 && article.title.length <= 120;
  const seoOk = Boolean(article.seoTitle && article.metaDescription && article.focusKeyword && (article.excerpt || '').length >= 40 && (article.tags || []).length > 0);
  checks.push(check('quality', 'headline_seo', 'Headline, summary and SEO fields', headlineOk && seoOk, `${headlineOk ? 'Headline OK' : 'Headline must be 20–120 characters'}; ${seoOk ? 'SEO title, description, focus keyword, summary and tags present' : 'an SEO title, meta description, focus keyword, summary (40+ characters) or tags are missing'}.`));
  const paras = paragraphs(article.content).map((p) => words(p).join(' '));
  const repeated = paras.length !== new Set(paras).size;
  checks.push(check('quality', 'no_repetition', 'No repeated paragraphs', !repeated, repeated ? 'A paragraph is repeated.' : 'No repetition.'));
  const img = article.featuredImage as { url?: string; alt?: string; credit?: string; license?: string } | undefined;
  const imageOk = !img?.url || Boolean(img.alt && img.credit && img.license);
  checks.push(check('quality', 'image_rights', 'Image rights recorded', imageOk, img?.url ? (imageOk ? 'Alt text, credit and licence recorded.' : 'The featured image needs alt text, a credit and a licence.') : 'No featured image (none is ever chosen by AI).'));

  const sourceTexts = members.map((m) => `${m.title}\n${m.description || ''}`);
  const copied = sharedRun(`${docToPlainText(article.content as RichDoc)}\n${en.content ? docToPlainText(en.content as RichDoc) : ''}`, sourceTexts);
  checks.push(check('quality', 'original_wording', 'Original wording (no copied sentences)', !copied, copied ? `${COPY_NGRAM}+ consecutive words match a source: "${copied.slice(0, 120)}…"` : `No run of ${COPY_NGRAM} words matches any source headline or summary.`));
  const ownTitles = [normalizeTitle(article.title), normalizeTitle(en.title || '')].filter(Boolean);
  const closest = Math.max(0, ...members.flatMap((m) => ownTitles.map((t) => titleSimilarity(t, normalizeTitle(m.title)))));
  checks.push(check('quality', 'original_headline', 'Original headline', closest < HEADLINE_COPY_SIMILARITY, `Closest source headline similarity ${closest.toFixed(2)} (must be below ${HEADLINE_COPY_SIMILARITY}).`));

  const otherDraft = members.find((m) => m.article && String(m.article) !== String(article._id));
  const since = new Date(Date.now() - settings.duplicateWindowHours * 3600_000);
  const recent = await ArticleModel.find({ _id: { $ne: article._id }, status: { $nin: ['rejected', 'archived'] }, createdAt: { $gte: since } })
    .select('title')
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();
  const own = normalizeTitle(article.title);
  const dup = recent.find((r) => titleSimilarity(own, normalizeTitle(r.title)) >= settings.relatedThreshold);
  checks.push(
    check(
      'quality',
      'no_duplicate',
      'Not a duplicate',
      !otherDraft && !dup,
      otherDraft ? 'Another story in this cluster already has an article.' : dup ? `Similar to an existing article: "${dup.title.slice(0, 100)}".` : `No similar article in the last ${settings.duplicateWindowHours} hours.`,
    ),
  );

  return { article, checks };
}

function decide(checks: AutoPublishCheck[]): 'eligible' | 'held' | 'quality_rejected' {
  if (checks.some((c) => !c.passed && (c.group === 'policy' || c.group === 'evidence'))) return 'held';
  if (checks.some((c) => !c.passed)) return 'quality_rejected';
  return 'eligible';
}

/** Reserves one auto-publication against the IST daily cap (atomic). */
async function reservePublication(max: number): Promise<(() => Promise<void>) | null> {
  if (max <= 0) return null;
  const key = `autopub:${istDay()}`;
  try {
    await AutomationCounterModel.findOneAndUpdate({ key, count: { $lt: max } }, { $inc: { count: 1 } }, { upsert: true, new: true });
  } catch (err: any) {
    if (err?.code === 11000) return null;
    throw err;
  }
  return () => AutomationCounterModel.updateOne({ key, count: { $gt: 0 } }, { $inc: { count: -1 } }).then(() => undefined);
}

export async function autoPublishedToday(): Promise<number> {
  const c = await AutomationCounterModel.findOne({ key: `autopub:${istDay()}` }).lean();
  return c?.count || 0;
}

/**
 * Evaluates a freshly generated automation draft and, if every rule passes and the settings allow it,
 * publishes it. Never throws (a failure leaves the article as a draft). Returns the decision.
 */
export async function autoPublishAfterDraft(articleId: string): Promise<AutoPublishDecision | null> {
  try {
    const settings = await getAutomationSettings();
    const evaluated = await evaluateArticle(articleId, settings);
    if (!evaluated) return null;
    const { article, checks } = evaluated;
    if (article.status !== 'draft') return null;

    const verdict = decide(checks);
    const reasons = checks.filter((c) => !c.passed).map((c) => `${c.label}: ${c.detail}`);
    let decision: AutoPublishDecision;
    if (verdict !== 'eligible') decision = verdict;
    else if (!settings.autoPublishEnabled || settings.paused) {
      decision = 'off';
      reasons.push(settings.paused ? 'Automation is paused.' : 'Automatic website publishing is switched off (dry run: this article would qualify).');
    } else if (settings.autoPublishManualApproval) {
      decision = 'ready';
      reasons.push('Manual approval mode is ON: an editor publishes it.');
    } else decision = 'published';

    let release: (() => Promise<void>) | null = null;
    if (decision === 'published') {
      release = await reservePublication(settings.maxAutoPublishPerDay);
      if (!release) {
        decision = 'ready';
        reasons.push(`The daily auto-publishing limit (${settings.maxAutoPublishPerDay}) is reached: an editor publishes it.`);
      }
    }

    const now = new Date();
    const record = { decision, checkedAt: now, checks: checks.map(({ key, label, passed, detail }) => ({ key, label, passed, detail })), reasons: reasons.slice(0, 20) };
    const summary = { decision, failed: checks.filter((c) => !c.passed).map((c) => c.key) };

    if (decision === 'published') {
      const set: Record<string, unknown> = { status: 'published', publishedAt: now, 'ai.autoPublish': { ...record, publishedAt: now } };
      if (settings.autoPublishEnglish && (article.en as { title?: string })?.title) set['en.status'] = 'reviewed';
      // Conditional: only a draft that nobody has touched meanwhile is published, exactly once.
      const result = await ArticleModel.updateOne(
        { _id: new Types.ObjectId(String(article._id)), status: 'draft', updatedAt: article.updatedAt, isTestData: { $ne: true } },
        { $set: set, $unset: { scheduledAt: '' } },
      );
      if (result.modifiedCount !== 1) {
        await release?.();
        decision = 'held';
        await ArticleModel.updateOne({ _id: article._id }, { $set: { 'ai.autoPublish': { ...record, decision, reasons: [...record.reasons, 'The article changed before it could be published; left for an editor.'] } } });
        await recordHistory(article._id, 'auto_publish_checked', AUTOMATION_ACTOR, { note: 'Auto-publishing skipped: the article changed meanwhile', meta: summary });
        return decision;
      }
      await recordHistory(article._id, 'auto_publish_checked', AUTOMATION_ACTOR, { note: 'All automatic publishing checks passed', meta: { ...summary, checks: record.checks } });
      await recordHistory(article._id, 'auto_published', AUTOMATION_ACTOR, {
        from: 'draft',
        to: 'published',
        note: `Published automatically (no human review)${set['en.status'] ? '; English version shown without human review' : ''}`,
        meta: summary,
      });
      onArticlePublished(article._id);
      await notifyPermission('articles.approve', {
        type: 'article.auto_published',
        title: 'Article published automatically',
        message: article.title,
        link: `/news/edit/${article._id}`,
        article: String(article._id),
      });
      logger.info(`News automation: auto-published article ${article._id} "${article.title}"`);
      return decision;
    }

    await ArticleModel.updateOne({ _id: article._id }, { $set: { 'ai.autoPublish': record } });
    await recordHistory(article._id, 'auto_publish_checked', AUTOMATION_ACTOR, {
      note:
        decision === 'ready'
          ? 'Eligible for automatic publishing; waiting for an editor'
          : decision === 'off'
            ? 'Would qualify for automatic publishing, but it is switched off'
            : decision === 'held'
              ? 'Held for editor review'
              : 'Not published: quality / originality checks failed',
      meta: summary,
    });
    return decision;
  } catch (err) {
    logger.error(`News automation: auto-publishing evaluation failed for article ${articleId}`, err);
    return null;
  }
}
