import type { Model } from 'mongoose';

/**
 * Build a URL slug. Keeps Latin letters/digits and Devanagari letters & marks
 * so Hindi titles produce readable (percent-encoded) URLs when no English slug is supplied.
 */
export function slugify(input: string, maxLength = 90): string {
  const slug = input
    .normalize('NFC')
    .toLowerCase()
    .replace(/[‘’'"`]/g, '')
    .replace(/[^a-z0-9ऀ-ॿ]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (slug.length <= maxLength) return slug;
  const cut = slug.slice(0, maxLength);
  const lastDash = cut.lastIndexOf('-');
  return (lastDash > 30 ? cut.slice(0, lastDash) : cut).replace(/-+$/, '');
}

export function isValidSlug(slug: string): boolean {
  return /^[a-z0-9ऀ-ॿ]+(?:-[a-z0-9ऀ-ॿ]+)*$/.test(slug);
}

/** Return a slug that is unique in the given collection, appending -2, -3 ... when needed. */
export async function uniqueSlug(
  model: Model<any>,
  base: string,
  excludeId?: string,
  fallback = 'item',
): Promise<string> {
  const root = slugify(base) || `${fallback}-${Date.now().toString(36)}`;
  let candidate = root;
  for (let i = 2; i < 500; i += 1) {
    const filter: Record<string, unknown> = { slug: candidate };
    if (excludeId) filter._id = { $ne: excludeId };
    const exists = await model.exists(filter);
    if (!exists) return candidate;
    candidate = `${root}-${i}`;
  }
  return `${root}-${Date.now().toString(36)}`;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
