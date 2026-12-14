import { Types } from 'mongoose';
import { TagModel } from '../models';
import { escapeRegex, uniqueSlug } from '../utils/slug';

const isObjectId = (v: string) => /^[a-f\d]{24}$/i.test(v);

/**
 * Resolve a mixed list of tag IDs and tag names to tag ObjectIds,
 * creating tags that don't exist yet. Duplicates are removed.
 */
export async function resolveTags(entries: string[] | undefined): Promise<Types.ObjectId[]> {
  if (!entries?.length) return [];
  const result: Types.ObjectId[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    let id: Types.ObjectId | null = null;
    if (isObjectId(entry)) {
      const found = await TagModel.findById(entry).select('_id').lean();
      if (found) id = found._id as Types.ObjectId;
    }
    if (!id) {
      const name = entry.replace(/^#/, '').slice(0, 80);
      const existing = await TagModel.findOne({ name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' } })
        .select('_id')
        .lean();
      if (existing) id = existing._id as Types.ObjectId;
      else {
        const slug = await uniqueSlug(TagModel, name, undefined, 'tag');
        const created = await TagModel.create({ name, slug });
        id = created._id;
      }
    }
    if (!seen.has(String(id))) {
      seen.add(String(id));
      result.push(id);
    }
  }
  return result;
}
