import type { Request, Response } from 'express';
import { can } from '../middleware/auth';
import { MediaModel } from '../models';
import * as mediaService from '../services/media.service';
import { ApiError } from '../utils/ApiError';
import { parseEmbedInput } from '../utils/embed';
import { sendSuccess } from '../utils/response';

export async function uploadMedia(req: Request, res: Response) {
  const media = await mediaService.uploadMedia(req.file!, req.body || {}, req.user!.id);
  sendSuccess(res, media.toJSON(), 201);
}

export async function listMedia(req: Request, res: Response) {
  const { items, meta } = await mediaService.listMedia(req.validatedQuery || {});
  sendSuccess(res, items, 200, { pagination: meta });
}

/** Without media.manage, a user may only change or delete images they uploaded. */
async function assertOwnMedia(req: Request) {
  if (can(req, 'media.manage')) return;
  const media = await MediaModel.findById(String(req.params.id)).select('uploadedBy').lean();
  if (!media) throw ApiError.notFound('Media not found');
  if (String(media.uploadedBy) !== req.user!.id) throw ApiError.forbidden('You can only edit images you uploaded');
}

export async function updateMedia(req: Request, res: Response) {
  await assertOwnMedia(req);
  sendSuccess(res, await mediaService.updateMediaMeta(String(req.params.id), req.body));
}

export async function replaceMedia(req: Request, res: Response) {
  await assertOwnMedia(req);
  sendSuccess(res, await mediaService.replaceMedia(String(req.params.id), req.file!));
}

export async function mediaUsage(req: Request, res: Response) {
  const media = await MediaModel.findById(String(req.params.id)).lean();
  if (!media) throw ApiError.notFound('Media not found');
  sendSuccess(res, await mediaService.getMediaUsage(media.publicId));
}

export async function deleteMedia(req: Request, res: Response) {
  const force = req.query.force === 'true';
  if (force && !can(req, 'media.manage')) throw ApiError.forbidden('Only admins can delete an image that is in use');
  await assertOwnMedia(req);
  await mediaService.deleteMedia(String(req.params.id), force);
  sendSuccess(res, { deleted: true });
}

/** Validates an embed URL/code for the editor and returns its canonical form. */
export async function parseEmbed(req: Request, res: Response) {
  const parsed = parseEmbedInput(String(req.body?.input || ''));
  if (!parsed) throw ApiError.badRequest('This link is not supported. Enter a YouTube, Instagram, X/Twitter or Facebook post link.');
  sendSuccess(res, parsed);
}
