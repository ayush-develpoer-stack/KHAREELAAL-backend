import { Types } from 'mongoose';
import { ArticleModel, CategoryModel } from '../models';
import { ApiError } from '../utils/ApiError';

export interface CategoryLean {
  _id: Types.ObjectId;
  name: string;
  slug: string;
  englishName?: string;
  description?: string;
  parent?: Types.ObjectId | null;
  isDistrict?: boolean;
  showInNav?: boolean;
  navOrder?: number;
  showOnHome?: boolean;
  homeOrder?: number;
  homeLayout?: string;
  homeTitle?: string;
  seoTitle?: string;
  metaDescription?: string;
  isActive?: boolean;
}

let cache: { items: CategoryLean[]; expires: number } | null = null;
const TTL_MS = 60_000;

export function invalidateCategoryCache() {
  cache = null;
}

/** All active categories, cached in-process (categories change rarely). */
export async function getActiveCategories(): Promise<CategoryLean[]> {
  if (cache && cache.expires > Date.now()) return cache.items;
  const items = (await CategoryModel.find({ isActive: true }).sort({ navOrder: 1, name: 1 }).lean()) as CategoryLean[];
  cache = { items, expires: Date.now() + TTL_MS };
  return items;
}

export async function findActiveCategoryBySlug(slug: string) {
  const all = await getActiveCategories();
  return all.find((c) => c.slug === slug) || null;
}

/** A category plus all of its descendants (e.g. "जिले" → every district). */
export async function getCategoryTreeIds(categoryId: Types.ObjectId | string): Promise<Types.ObjectId[]> {
  const all = await getActiveCategories();
  const root = new Types.ObjectId(String(categoryId));
  const ids: Types.ObjectId[] = [root];
  const queue = [String(root)];
  while (queue.length) {
    const current = queue.shift()!;
    for (const c of all) {
      if (c.parent && String(c.parent) === current && !ids.some((i) => i.equals(c._id))) {
        ids.push(c._id);
        queue.push(String(c._id));
      }
    }
  }
  return ids;
}

export async function getPublicCategoryTree() {
  const all = await getActiveCategories();
  return all.map((c) => ({
    _id: c._id,
    name: c.name,
    slug: c.slug,
    englishName: c.englishName,
    description: c.description,
    parent: c.parent,
    isDistrict: c.isDistrict,
    showInNav: c.showInNav,
    navOrder: c.navOrder,
    seoTitle: c.seoTitle,
    metaDescription: c.metaDescription,
  }));
}

export async function assertNoCycle(categoryId: string, parentId: string | null | undefined) {
  if (!parentId) return;
  if (parentId === categoryId) throw ApiError.badRequest('A category cannot be its own parent');
  let current: string | null = parentId;
  for (let depth = 0; current && depth < 20; depth += 1) {
    const parentDoc: { parent?: Types.ObjectId | null } | null = await CategoryModel.findById(current).select('parent').lean();
    if (!parentDoc) throw ApiError.badRequest('Parent category not found');
    if (parentDoc.parent && String(parentDoc.parent) === categoryId) throw ApiError.badRequest('This relationship would create a cycle');
    current = parentDoc.parent ? String(parentDoc.parent) : null;
  }
}

export async function deleteCategory(id: string) {
  const [articleCount, childCount] = await Promise.all([
    ArticleModel.countDocuments({ category: id }),
    CategoryModel.countDocuments({ parent: id }),
  ]);
  if (articleCount > 0) {
    throw ApiError.conflict(`This category has ${articleCount} article(s). Move them to another category first, or deactivate the category.`, 'CATEGORY_IN_USE');
  }
  if (childCount > 0) throw ApiError.conflict('This category has subcategories. Remove them first.', 'CATEGORY_HAS_CHILDREN');
  const deleted = await CategoryModel.findByIdAndDelete(id);
  if (!deleted) throw ApiError.notFound('Category not found');
  invalidateCategoryCache();
}
