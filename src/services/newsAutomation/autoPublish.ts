import { Types } from 'mongoose';
import { ArticleModel, AutomationCounterModel, GENERATION_RIGHTS, NewsItemModel, NewsSourceModel } from '../../models';
import { logger } from '../../utils/logger';
import { docToPlainText, readingTimeMinutes, type RichDoc, type RichNode } from '../../utils/richText';
import { notifyPermission } from '../notification.service';
import { recordHistory } from '../publish.service';
import { revalidateArticle } from '../revalidate.service';
import { onArticlePublished } from '../social/social.service';
import { normalizeTitle, titleSimilarity } from './dedupe';
import { checkClaims, type MaterialSource } from './factCheck';
import { countMarkers, evaluateHardBlocks, markerCleanupPlan, MARKER, unmatchedNumbers } from './hardBlocks';
import { activeCategories } from './topics';
import { routinePublicNoticeExemption } from './sensitivity';
import { getAutomationSettings, istDay, type AutomationSettingsDoc } from './settings';

/**
 * FULL AUTO-PUBLISH of AI News Automation drafts (no editor), with a kill switch.
 *
 * A draft is published automatically unless a HARD-BLOCK applies (see hardBlocks.ts):
 *   (a) allegation without an official source   (b) communal / religious tension
 *   (c) unconfirmed viral claim                  (d) [VERIFY] marker / failed fact check / conflicts / too little information
 *   (e) election speculation                     (f) copied wording or headline (originality)
 *   (g) health advice (medicine, dosage, treatment advice, home remedies)
 * and the quality gates pass: ≥1 rights-cleared source link, every number in the headline and summary found
 * in the source text, not a duplicate (72 h), ≥80 Hindi words, image (if any) licensed and credited.
 *
 * Nothing here verifies that a story is TRUE; the checks are conservative machine rules. Every held or
 * rejected draft gets its reasons saved (ai.autoPublish.reasons) and shown in the admin.
 *
 * Decisions:
 *   published         every check passed, auto-publish ON, manual approval OFF → live, website revalidated
 *   ready             every check passed, but manual approval is ON (or the daily cap is reached)
 *   off               every check passed, but the kill switch is OFF (or automation is paused)
 *   held              a hard-block applies → editor review
 *   quality_rejected  a quality gate failed → stays a draft for an editor
 */

export type AutoPublishDecision = 'published' | 'ready' | 'off' | 'held' | 'quality_rejected';
type CheckGroup = 'policy' | 'quality';

export interface AutoPublishCheck {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
  group: CheckGroup;
}

const AUTOMATION_ACTOR = { name: 'AI News Automation' };
export const MIN_HI_WORDS = 80;
const MIN_EN_WORDS = 60;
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

/**
 * The text that goes live and so must be original: the Hindi article, plus the English version only when it
 * is published without review (autoPublishEnglish). A hidden English draft naturally repeats English source
 * phrases (official names, programme titles) and is never shown before an editor reviews it.
 */
export function publicTextsForOriginality(hi: { title: string; body: string }, en: { title: string; body: string }, autoPublishEnglish: boolean) {
  return {
    body: autoPublishEnglish ? `${hi.body}\n${en.body}` : hi.body,
    titles: (autoPublishEnglish ? [hi.title, en.title] : [hi.title]).filter(Boolean),
  };
}

function check(group: CheckGroup, key: string, label: string, passed: boolean, detail: string): AutoPublishCheck {
  return { group, key, label, passed, detail };
}

/**
 * Routine-notice exemption for a story cluster (see sensitivity.ts). Still used at draft time for the
 * fact-check status: an AI-only "politics" label on a routine official notice does not force "needs review".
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

/**
 * Removes [VERIFY] placeholders from a rich-text document (text nodes only). Returns the new document and
 * how many placeholders were removed; a placeholder split across formatting nodes is not touched.
 */
export function stripMarkersInDoc(doc: RichDoc | null | undefined): { doc: RichDoc | null; removed: number } {
  if (!doc) return { doc: null, removed: 0 };
  let removed = 0;
  const all = new RegExp(`[ \\t]*${MARKER.source}`, 'gi');
  const walk = (node: RichNode): RichNode => {
    const next: RichNode = { ...node };
    if (typeof node.text === 'string') {
      const n = (node.text.match(all) || []).length;
      if (n) {
        removed += n;
        next.text = node.text.replace(all, '').replace(/[ \t]+([।.,;:!?])/g, '$1');
      }
    }
    if (node.content) next.content = node.content.map(walk).filter((c) => !(c.type === 'text' && !c.text));
    return next;
  };
  return { doc: walk(doc as unknown as RichNode) as unknown as RichDoc, removed };
}

/**
 * Re-runs the automated claim check (no AI call) with the current rules, e.g. publication dates, using the
 * claims the AI listed at draft time and the story's sources.
 */
async function recheckClaims(
  stored: { text?: string; type?: string; sources?: string[]; check?: string }[],
  members: { sourceName: string; rightsMode: string; title: string; description?: string | null; sourcePublishedAt?: Date | null }[],
  editorNotes: string,
  sourcesConflict: boolean,
) {
  if (!stored.length) return stored;
  const ordered = [...members.filter((m) => (GENERATION_RIGHTS as string[]).includes(m.rightsMode)), ...members.filter((m) => m.rightsMode === 'metadata_only')];
  const material: MaterialSource[] = ordered.map((m) => {
    const usable = (GENERATION_RIGHTS as string[]).includes(m.rightsMode);
    return { name: m.sourceName, usable, text: `${m.title}\n${usable ? m.description || '' : ''}`, publishedAt: m.sourcePublishedAt || null };
  });
  const result = checkClaims({
    claims: stored.map((c) => ({
      text: c.text || '',
      type: c.type || '',
      sources: material.map((m, i) => ((c.sources || []).includes(m.name) ? i + 1 : 0)).filter(Boolean),
    })),
    material,
    editorNotes,
    categories: await activeCategories(),
    sourcesConflict,
    sufficientInformation: true,
    sensitivity: [],
  });
  return result.claims;
}

/** Evaluation of every rule (no side effects). Exported for tests and for the re-check action. */
export async function evaluateArticle(articleId: string, settings: AutomationSettingsDoc) {
  const article = await ArticleModel.findById(articleId).select('+contentText +en.contentText').lean();
  if (!article || !article.ai?.newsItem) return null;
  const item = await NewsItemModel.findById(article.ai.newsItem).lean();
  const members = item ? await NewsItemModel.find({ cluster: item.cluster || item._id }).lean() : [];

  // Lone [VERIFY] placeholders for a missing side detail are removed instead of holding the draft (see
  // markerCleanupPlan); the cleaned text is what is checked and, if everything passes, what is published.
  const en = (article.en || {}) as { title?: string; subtitle?: string; excerpt?: string; content?: unknown };
  const rawHiBody = docToPlainText(article.content as RichDoc);
  const rawEnBody = en.content ? docToPlainText(en.content as RichDoc) : '';
  const sufficientInformation = item?.status !== 'needs_research';
  const cleanup = markerCleanupPlan({
    hiHead: [article.title, article.subtitle, article.excerpt].join('\n'),
    hiBody: rawHiBody,
    enHead: [en.title, en.subtitle, en.excerpt].join('\n'),
    enBody: rawEnBody,
    sufficientInformation,
  });
  let cleaned: { content: RichDoc | null; enContent: RichDoc | null; removed: number } | null = null;
  if (cleanup.allowed) {
    const hi = stripMarkersInDoc(article.content as RichDoc);
    const enDoc = stripMarkersInDoc(en.content as RichDoc);
    // Every placeholder must have been inside one text node, else the draft keeps it (and is held).
    if (hi.removed + enDoc.removed === cleanup.removed && !countMarkers(docToPlainText(hi.doc)) && !countMarkers(docToPlainText(enDoc.doc))) {
      cleaned = { content: hi.doc, enContent: en.content ? enDoc.doc : null, removed: cleanup.removed };
    }
  }
  const hiBody = cleaned ? docToPlainText(cleaned.content) : rawHiBody;
  const hiText = [article.title, article.subtitle, article.excerpt, hiBody].join('\n');
  const enBody = cleaned && cleaned.enContent ? docToPlainText(cleaned.enContent) : rawEnBody;
  const enText = [en.title, en.excerpt, enBody].join('\n');
  const usable = members.filter((m) => (GENERATION_RIGHTS as string[]).includes(m.rightsMode));
  const storedClaims = (article.ai.claims || []) as { text?: string; type?: string; sources?: string[]; check?: string }[];
  const claims = await recheckClaims(storedClaims, members, (item?.editorNotes || '').trim(), item?.verification?.status === 'conflicting');
  const checks: AutoPublishCheck[] = [];

  /* ---- hard-blocks a–e, g ---- */
  const policy = evaluateHardBlocks({
    hiText,
    enText,
    claims,
    aiSensitivity: (article.ai.sensitivity || []) as string[],
    sources: usable.map((m) => ({ trustLevel: m.trustLevel, rightsMode: m.rightsMode, title: m.title, description: m.description || '' })),
    verificationStatus: article.ai.verificationStatus || undefined,
    conflicts: ((item?.verification?.conflicts || []) as string[]).length + (article.ai.sourceCoverage === 'conflicting' ? 1 : 0),
    sufficientInformation,
    removedMarkers: cleaned?.removed || 0,
  });
  for (const p of policy) checks.push(check('policy', p.key, p.label, p.passed, p.detail));

  /* ---- hard-block f: originality (copied wording or headline) ---- */
  const sourceTexts = members.map((m) => `${m.title}\n${m.description || ''}`);
  const publicTexts = publicTextsForOriginality({ title: article.title, body: hiBody }, { title: en.title || '', body: enBody }, Boolean(settings.autoPublishEnglish));
  const copied = sharedRun(publicTexts.body, sourceTexts);
  const ownTitles = publicTexts.titles.map((t) => normalizeTitle(t)).filter(Boolean);
  const closest = Math.max(0, ...members.flatMap((m) => ownTitles.map((t) => titleSimilarity(t, normalizeTitle(m.title)))));
  const original = !copied && closest < HEADLINE_COPY_SIMILARITY;
  checks.push(
    check(
      'policy',
      'hb_originality',
      'Hard-block (f): originality',
      original,
      copied
        ? `${COPY_NGRAM}+ consecutive words match a source: "${copied.slice(0, 120)}…"`
        : closest >= HEADLINE_COPY_SIMILARITY
          ? `The headline is too close to a source headline (similarity ${closest.toFixed(2)}, limit ${HEADLINE_COPY_SIMILARITY}).`
          : `Own wording (no run of ${COPY_NGRAM} words shared with a source; headline similarity ${closest.toFixed(2)}).`,
    ),
  );
  checks.push(check('policy', 'not_test_data', 'Not test data', (article as { isTestData?: boolean }).isTestData !== true, 'Development test data is never published.'));

  /* ---- quality gates ---- */
  const usableUrls = new Set(usable.map((m) => m.url));
  const refs = ((article.sourceReferences || []) as { title?: string; url?: string }[]).filter((r) => r.url && usableUrls.has(r.url));
  checks.push(check('quality', 'source_link', 'Rights-cleared source link', refs.length >= 1, refs.length ? `${refs.length} rights-cleared source link(s) in the article.` : 'The article links no rights-cleared (official or licensed) source.'));

  const missingNumbers = unmatchedNumbers(`${article.title}\n${article.excerpt || ''}`, usable.map((m) => `${m.title}\n${m.description || ''}`), usable.map((m) => m.sourcePublishedAt));
  checks.push(check('quality', 'numbers_match', 'Headline and summary match the source', missingNumbers.length === 0, missingNumbers.length ? `Number(s) not in the source text: ${missingNumbers.slice(0, 5).join(', ')}.` : 'Every number in the headline and summary appears in the source text.'));

  const hiWords = words(hiBody).length;
  const enWords = enBody ? words(enBody).length : 0;
  const lengthOk = hiWords >= MIN_HI_WORDS && (!settings.autoPublishEnglish || enWords >= MIN_EN_WORDS);
  checks.push(check('quality', 'length', 'Article length', lengthOk, `Hindi ${hiWords} words (min ${MIN_HI_WORDS})${settings.autoPublishEnglish ? `, English ${enWords} words (min ${MIN_EN_WORDS})` : ''}.`));

  const img = article.featuredImage as { url?: string; alt?: string; credit?: string; license?: string } | undefined;
  const imageOk = !img?.url || Boolean(img.alt && img.credit && img.license);
  checks.push(check('quality', 'image_rights', 'Image licensed and credited', imageOk, img?.url ? (imageOk ? 'Alt text, credit and licence recorded.' : 'The featured image needs alt text, a credit and a licence.') : 'No featured image.'));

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

  return { article, checks, claims, cleaned };
}

export function verdictOf(checks: AutoPublishCheck[]): 'eligible' | 'held' | 'quality_rejected' {
  if (checks.some((c) => !c.passed && c.group === 'policy')) return 'held';
  if (checks.some((c) => !c.passed)) return 'quality_rejected';
  return 'eligible';
}

/** Decision from the checks and the switches (no side effects). */
export function decisionFor(checks: AutoPublishCheck[], settings: Pick<AutomationSettingsDoc, 'autoPublishEnabled' | 'paused' | 'autoPublishManualApproval'>): { decision: AutoPublishDecision; reasons: string[] } {
  const verdict = verdictOf(checks);
  const reasons = checks.filter((c) => !c.passed).map((c) => `${c.label}: ${c.detail}`);
  if (verdict !== 'eligible') return { decision: verdict, reasons };
  if (!settings.autoPublishEnabled || settings.paused) {
    return { decision: 'off', reasons: [...reasons, settings.paused ? 'Automation is paused.' : 'Auto-publish is switched OFF (kill switch): this article would qualify.'] };
  }
  if (settings.autoPublishManualApproval) return { decision: 'ready', reasons: [...reasons, 'Manual approval mode is ON: an editor publishes it.'] };
  return { decision: 'published', reasons };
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

interface RunOptions {
  /** 'draft' right after generation; 'recheck' when an admin re-checks existing drafts under the rules. */
  mode?: 'draft' | 'recheck';
  /** Evaluate only: nothing is saved or published. */
  dryRun?: boolean;
}

export interface AutoPublishResult {
  articleId: string;
  title: string;
  decision: AutoPublishDecision;
  reasons: string[];
  checks: { key: string; label: string; passed: boolean; detail: string }[];
}

/**
 * Evaluates an automation draft and, if every rule passes and the switches allow it, publishes it.
 * Never throws (a failure leaves the article as a draft). Returns the result (null when not applicable).
 */
export async function runAutoPublish(articleId: string, opts: RunOptions = {}): Promise<AutoPublishResult | null> {
  const mode = opts.mode || 'draft';
  try {
    const settings = await getAutomationSettings();
    const evaluated = await evaluateArticle(articleId, settings);
    if (!evaluated) return null;
    const { article, checks, claims, cleaned } = evaluated;
    if (article.status !== 'draft') return null;

    let { decision, reasons } = decisionFor(checks, settings);
    const plainChecks = checks.map(({ key, label, passed, detail }) => ({ key, label, passed, detail }));
    if (opts.dryRun) return { articleId: String(article._id), title: article.title, decision, reasons, checks: plainChecks };

    let release: (() => Promise<void>) | null = null;
    if (decision === 'published') {
      release = await reservePublication(settings.maxAutoPublishPerDay);
      if (!release) {
        decision = 'ready';
        reasons = [...reasons, `The daily auto-publish limit (${settings.maxAutoPublishPerDay}) is reached: it waits for an editor or tomorrow's re-check.`];
      }
    }

    const now = new Date();
    const record = { decision, checkedAt: now, checks: plainChecks, reasons: reasons.slice(0, 20), ...(mode === 'recheck' ? { mode } : {}) };
    const summary = { decision, mode, failed: checks.filter((c) => !c.passed).map((c) => c.key) };
    const result: AutoPublishResult = { articleId: String(article._id), title: article.title, decision, reasons: record.reasons, checks: plainChecks };

    if (decision === 'published') {
      const set: Record<string, unknown> = { status: 'published', publishedAt: now, 'ai.autoPublish': { ...record, publishedAt: now }, 'ai.claims': claims };
      if (cleaned) {
        // The published text is the checked text: lone [VERIFY] placeholders removed.
        const text = docToPlainText(cleaned.content);
        Object.assign(set, { content: cleaned.content, contentText: text, readingTime: readingTimeMinutes(text) });
        if (cleaned.enContent) Object.assign(set, { 'en.content': cleaned.enContent, 'en.contentText': docToPlainText(cleaned.enContent) });
      }
      if (settings.autoPublishEnglish && (article.en as { title?: string })?.title) set['en.status'] = 'reviewed';
      // Conditional: only a draft that nobody has touched meanwhile is published, exactly once.
      const updated = await ArticleModel.updateOne(
        { _id: new Types.ObjectId(String(article._id)), status: 'draft', updatedAt: article.updatedAt, isTestData: { $ne: true } },
        { $set: set, $unset: { scheduledAt: '' } },
      );
      if (updated.modifiedCount !== 1) {
        await release?.();
        const heldReasons = [...record.reasons, 'The article changed before it could be published; left for an editor.'];
        await ArticleModel.updateOne({ _id: article._id }, { $set: { 'ai.autoPublish': { ...record, decision: 'held', reasons: heldReasons } } });
        await recordHistory(article._id, 'auto_publish_checked', AUTOMATION_ACTOR, { note: 'Auto-publish skipped: the article changed meanwhile', meta: summary });
        return { ...result, decision: 'held', reasons: heldReasons };
      }
      const note = mode === 'recheck' ? 'Published after re-check under new rules (no human review)' : 'Published automatically (no human review)';
      await recordHistory(article._id, 'auto_publish_checked', AUTOMATION_ACTOR, {
        note: `${mode === 'recheck' ? 'Re-checked under the new rules: all checks passed' : 'All automatic publishing checks passed'}${cleaned ? `; ${cleaned.removed} lone [VERIFY] placeholder(s) for a missing side detail removed from the text` : ''}`,
        meta: { ...summary, checks: record.checks, ...(cleaned ? { removedPlaceholders: cleaned.removed } : {}) },
      });
      await recordHistory(article._id, 'auto_published', AUTOMATION_ACTOR, { from: 'draft', to: 'published', note: `${note}${set['en.status'] ? '; English version shown without human review' : ''}`, meta: summary });
      onArticlePublished(article._id);
      revalidateArticle(article._id, mode === 'recheck' ? 'published after re-check' : 'auto-published');
      await notifyPermission('articles.approve', {
        type: 'article.auto_published',
        title: 'Article published automatically',
        message: article.title,
        link: `/news/edit/${article._id}`,
        article: String(article._id),
      });
      logger.info(`News automation: auto-published article ${article._id} "${article.title}" (${mode})`);
      return result;
    }

    await ArticleModel.updateOne({ _id: article._id }, { $set: { 'ai.autoPublish': record, 'ai.claims': claims } });
    await recordHistory(article._id, 'auto_publish_checked', AUTOMATION_ACTOR, {
      note:
        (mode === 'recheck' ? 'Re-checked under the new rules: ' : '') +
        (decision === 'ready'
          ? 'Eligible for automatic publishing; waiting for an editor'
          : decision === 'off'
            ? 'Would qualify for automatic publishing, but auto-publish is switched off'
            : decision === 'held'
              ? 'Held for editor review (hard-block)'
              : 'Not published: a quality gate failed'),
      meta: summary,
    });
    return result;
  } catch (err) {
    logger.error(`News automation: auto-publish evaluation failed for article ${articleId}`, err);
    return null;
  }
}

/** Right after a draft is generated. */
export async function autoPublishAfterDraft(articleId: string): Promise<AutoPublishDecision | null> {
  return (await runAutoPublish(articleId, { mode: 'draft' }))?.decision ?? null;
}

/**
 * Re-checks automation drafts that are still drafts (held / rejected / never decided) under the current rules.
 * dryRun: returns what would happen, saves nothing. Otherwise publishes the drafts that pass every rule.
 */
export async function recheckDrafts(opts: { dryRun: boolean; articleIds?: string[]; limit?: number }): Promise<AutoPublishResult[]> {
  const filter: Record<string, unknown> = { status: 'draft', 'ai.newsItem': { $exists: true }, isTestData: { $ne: true } };
  if (opts.articleIds?.length) filter._id = { $in: opts.articleIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)) };
  const drafts = await ArticleModel.find(filter).select('_id').sort({ createdAt: 1 }).limit(Math.min(opts.limit || 200, 500)).lean();
  const results: AutoPublishResult[] = [];
  for (const d of drafts) {
    const r = await runAutoPublish(String(d._id), { mode: 'recheck', dryRun: opts.dryRun });
    if (r) results.push(r);
  }
  return results;
}
