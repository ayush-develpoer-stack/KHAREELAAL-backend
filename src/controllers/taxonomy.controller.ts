import type { Request, Response } from 'express';
import { ArticleModel, AuthorModel, CategoryModel, TagModel } from '../models';
import * as categoryService from '../services/category.service';
import { ApiError } from '../utils/ApiError';
import { buildPaginationMeta, parsePagination, sendSuccess } from '../utils/response';
import { escapeRegex, uniqueSlug } from '../utils/slug';

/* ============================== Categories ============================== */

export async function listPublicCategories(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  sendSuccess(res, await categoryService.getPublicCategoryTree());
}

export async function getPublicCategory(req: Request, res: Response) {
  const category = await categoryService.findActiveCategoryBySlug(String(req.params.slug));
  if (!category) throw ApiError.notFound('श्रेणी नहीं मिली');
  const all = await categoryService.getActiveCategories();
  const children = all.filter((c) => c.parent && String(c.parent) === String(category._id)).map((c) => ({ _id: c._id, name: c.name, slug: c.slug }));
  const parent = category.parent ? all.find((c) => String(c._id) === String(category.parent)) : null;
  sendSuccess(res, { ...category, children, parent: parent ? { _id: parent._id, name: parent.name, slug: parent.slug } : null });
}

export async function listAdminCategories(_req: Request, res: Response) {
  const [categories, counts] = await Promise.all([
    CategoryModel.find().sort({ navOrder: 1, name: 1 }).lean(),
    ArticleModel.aggregate<{ _id: unknown; count: number }>([{ $group: { _id: '$category', count: { $sum: 1 } } }]),
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.count]));
  sendSuccess(res, categories.map((c) => ({ ...c, articleCount: byId.get(String(c._id)) || 0 })));
}

export async function createCategory(req: Request, res: Response) {
  if (req.body.parent) await categoryService.assertNoCycle('new', req.body.parent);
  const created = await CategoryModel.create(req.body);
  categoryService.invalidateCategoryCache();
  sendSuccess(res, created.toJSON(), 201);
}

export async function updateCategory(req: Request, res: Response) {
  const id = String(req.params.id);
  if (req.body.parent !== undefined) await categoryService.assertNoCycle(id, req.body.parent);
  const updated = await CategoryModel.findByIdAndUpdate(id, { $set: req.body }, { returnDocument: 'after', runValidators: true }).lean();
  if (!updated) throw ApiError.notFound('Category not found');
  categoryService.invalidateCategoryCache();
  sendSuccess(res, updated);
}

export async function reorderCategories(req: Request, res: Response) {
  const items = req.body.items as { id: string; navOrder?: number; homeOrder?: number }[];
  await CategoryModel.bulkWrite(
    items.map((i) => ({
      updateOne: {
        filter: { _id: i.id },
        update: { $set: { ...(i.navOrder !== undefined ? { navOrder: i.navOrder } : {}), ...(i.homeOrder !== undefined ? { homeOrder: i.homeOrder } : {}) } },
      },
    })),
  );
  categoryService.invalidateCategoryCache();
  sendSuccess(res, { updated: items.length });
}

export async function deleteCategory(req: Request, res: Response) {
  await categoryService.deleteCategory(String(req.params.id));
  sendSuccess(res, { deleted: true });
}

/* ================================= Tags ================================= */

export async function getPublicTag(req: Request, res: Response) {
  const tag = await TagModel.findOne({ slug: String(req.params.slug) }).lean();
  if (!tag) throw ApiError.notFound('टैग नहीं मिला');
  sendSuccess(res, tag);
}

export async function listTags(req: Request, res: Response) {
  const { page, limit, skip } = parsePagination(req.query as Record<string, unknown>, { limit: 50, max: 200 });
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  const filter = q ? { name: { $regex: escapeRegex(q), $options: 'i' } } : {};
  const [items, total] = await Promise.all([
    TagModel.aggregate([
      { $match: filter },
      { $sort: { name: 1 } },
      { $skip: skip },
      { $limit: limit },
      { $lookup: { from: 'articles', localField: '_id', foreignField: 'tags', as: 'a', pipeline: [{ $project: { _id: 1 } }] } },
      { $addFields: { articleCount: { $size: '$a' } } },
      { $project: { a: 0, __v: 0 } },
    ]),
    TagModel.countDocuments(filter),
  ]);
  sendSuccess(res, items, 200, { pagination: buildPaginationMeta(page, limit, total) });
}

export async function createTag(req: Request, res: Response) {
  const slug = await uniqueSlug(TagModel, req.body.slug || req.body.name, undefined, 'tag');
  const tag = await TagModel.create({ ...req.body, slug });
  sendSuccess(res, tag.toJSON(), 201);
}

export async function updateTag(req: Request, res: Response) {
  const id = String(req.params.id);
  const update = { ...req.body };
  if (update.slug) update.slug = await uniqueSlug(TagModel, update.slug, id, 'tag');
  else delete update.slug;
  const tag = await TagModel.findByIdAndUpdate(id, { $set: update }, { returnDocument: 'after', runValidators: true }).lean();
  if (!tag) throw ApiError.notFound('Tag not found');
  sendSuccess(res, tag);
}

export async function deleteTag(req: Request, res: Response) {
  const id = String(req.params.id);
  const tag = await TagModel.findByIdAndDelete(id);
  if (!tag) throw ApiError.notFound('Tag not found');
  await ArticleModel.updateMany({ tags: tag._id }, { $pull: { tags: tag._id } }, { timestamps: false });
  sendSuccess(res, { deleted: true });
}

/* ================================ Authors ================================ */

export async function getPublicAuthor(req: Request, res: Response) {
  const author = await AuthorModel.findOne({ slug: String(req.params.slug), isActive: true }).select('-email -user').lean();
  if (!author) throw ApiError.notFound('लेखक नहीं मिला');
  sendSuccess(res, author);
}

export async function listAuthors(_req: Request, res: Response) {
  const [authors, counts] = await Promise.all([
    AuthorModel.find().sort({ isDesk: -1, name: 1 }).populate('user', 'name email').lean(),
    ArticleModel.aggregate<{ _id: unknown; count: number }>([{ $group: { _id: '$author', count: { $sum: 1 } } }]),
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.count]));
  sendSuccess(res, authors.map((a) => ({ ...a, articleCount: byId.get(String(a._id)) || 0 })));
}

export async function createAuthor(req: Request, res: Response) {
  const slug = await uniqueSlug(AuthorModel, req.body.slug || req.body.name, undefined, 'author');
  const author = await AuthorModel.create({ ...req.body, slug, avatar: req.body.avatar || undefined });
  sendSuccess(res, author.toJSON(), 201);
}

export async function updateAuthor(req: Request, res: Response) {
  const id = String(req.params.id);
  const update: Record<string, unknown> = { ...req.body };
  if (update.slug) update.slug = await uniqueSlug(AuthorModel, String(update.slug), id, 'author');
  else delete update.slug;
  const unset: Record<string, ''> = {};
  if (update.avatar === null) {
    delete update.avatar;
    unset.avatar = '';
  }
  const author = await AuthorModel.findByIdAndUpdate(
    id,
    { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!author) throw ApiError.notFound('Author not found');
  sendSuccess(res, author);
}

export async function deleteAuthor(req: Request, res: Response) {
  const id = String(req.params.id);
  const count = await ArticleModel.countDocuments({ author: id });
  if (count > 0) throw ApiError.conflict(`This author has ${count} article(s). Deactivate the author instead of deleting.`, 'AUTHOR_IN_USE');
  const deleted = await AuthorModel.findByIdAndDelete(id);
  if (!deleted) throw ApiError.notFound('Author not found');
  sendSuccess(res, { deleted: true });
}
