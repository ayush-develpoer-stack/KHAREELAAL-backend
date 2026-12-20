import { ArticleModel, GENERATION_RIGHTS, NewsItemModel } from '../../models';
import { logger } from '../../utils/logger';
import { recordHistory } from '../publish.service';

/**
 * "needs_research": the AI (or the rights check) found too little usable information for a fair story,
 * e.g. a feed teaser that is only an opinion line. Such a story is never published automatically.
 *
 * Every cycle, with no AI call:
 *   - a SECOND rights-cleared source (an approved catalog feed) that joined the story's cluster after the draft
 *     was made → the story is queued again, so the next draft has more material;
 *   - otherwise, after NEEDS_RESEARCH_TTL_HOURS the story is dropped (status "ignored", the untouched AI draft
 *     archived) instead of staying stuck. An editor can restore both.
 * A draft an editor has edited since generation is never archived.
 */
export const NEEDS_RESEARCH_TTL_HOURS = 24;
/** An AI draft counts as untouched when it was last saved within this time after generation. */
const UNTOUCHED_SLACK_MS = 10 * 60_000;
const ACTOR = { name: 'AI News Automation' };

export interface NeedsResearchMember {
  source: unknown;
  sourceName: string;
  rightsMode: string;
  createdAt?: Date | string | null;
}

/** Pure decision for one needs_research story. */
export function needsResearchDecision(input: {
  item: { source: unknown; since: Date | string | null | undefined };
  members: NeedsResearchMember[];
  now?: Date;
}): { action: 'requeue' | 'drop' | 'wait'; reason: string } {
  const now = input.now || new Date();
  const since = new Date(input.item.since || now).getTime();
  const usable = input.members.filter((m) => (GENERATION_RIGHTS as string[]).includes(m.rightsMode));
  const distinct = new Set(usable.map((m) => String(m.source)));
  const newcomer = usable.find((m) => String(m.source) !== String(input.item.source) && m.createdAt && new Date(m.createdAt).getTime() > since);
  if (newcomer && distinct.size >= 2) return { action: 'requeue', reason: `A second rights-cleared source (${newcomer.sourceName}) now carries this story.` };
  if (now.getTime() - since >= NEEDS_RESEARCH_TTL_HOURS * 3600_000) {
    return { action: 'drop', reason: `No second rights-cleared source in ${NEEDS_RESEARCH_TTL_HOURS} h.` };
  }
  return { action: 'wait', reason: 'Waiting for a second source.' };
}

export async function resolveNeedsResearch(now = new Date()): Promise<{ requeued: number; dropped: number }> {
  const out = { requeued: 0, dropped: 0 };
  const items = await NewsItemModel.find({ status: 'needs_research' }).sort({ updatedAt: 1 }).limit(200).lean();
  for (const item of items) {
    try {
      const members = await NewsItemModel.find({ cluster: item.cluster || item._id }).select('source sourceName rightsMode createdAt').lean();
      const since = item.generatedAt || item.updatedAt;
      const d = needsResearchDecision({ item: { source: item.source, since }, members, now });
      if (d.action === 'wait') continue;

      const article = item.article ? await ArticleModel.findById(item.article).select('status updatedAt').lean() : null;
      const untouched = !article || (article.status === 'draft' && new Date(article.updatedAt as Date).getTime() <= new Date(since as Date).getTime() + UNTOUCHED_SLACK_MS);
      if (!untouched) continue; // an editor is working on it

      if (d.action === 'requeue') {
        const r = await NewsItemModel.updateOne(
          { _id: item._id, status: 'needs_research' },
          { $set: { status: 'queued', attempts: 0, nextAttemptAt: null, lastError: `${d.reason} Drafting again.` } },
        );
        out.requeued += r.modifiedCount;
        continue;
      }
      const r = await NewsItemModel.updateOne(
        { _id: item._id, status: 'needs_research' },
        { $set: { status: 'ignored', lastError: `Dropped automatically: ${d.reason} An editor can restore it.` } },
      );
      if (!r.modifiedCount) continue;
      out.dropped += 1;
      if (article) {
        const a = await ArticleModel.updateOne({ _id: article._id, status: 'draft', updatedAt: article.updatedAt }, { $set: { status: 'archived' } });
        if (a.modifiedCount) {
          await recordHistory(article._id, 'archived', ACTOR, {
            from: 'draft',
            to: 'archived',
            note: `Archived automatically: the story needed research for ${NEEDS_RESEARCH_TTL_HOURS} h and no second rights-cleared source matched. Restore it to work on it.`,
          });
        }
      }
    } catch (err) {
      logger.warn(`News automation: needs-research housekeeping failed for item ${item._id}: ${(err as Error).message}`);
    }
  }
  return out;
}
