import type { Request, Response } from 'express';
import * as service from '../services/submission.service';
import { sendSuccess } from '../utils/response';
import { localizeMessage, requestLang } from '../utils/i18n';
import { actorOf } from './article.controller';

const id = (req: Request) => String(req.params.id);

export async function create(req: Request, res: Response) {
  const files = (req.files as Express.Multer.File[] | undefined) || [];
  const result = await service.createSubmission(req.body, files, req.ip || '');
  sendSuccess(res, { ...result, consentText: localizeMessage(service.CONSENT_TEXT, requestLang(req)) }, 201);
}

export async function track(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, await service.getTracking(req.validatedQuery.code, req.validatedQuery.token));
}

export async function resubmit(req: Request, res: Response) {
  const { code, token, ...rest } = req.body;
  sendSuccess(res, await service.resubmit(code, token, rest));
}

export async function consentText(req: Request, res: Response) {
  sendSuccess(res, { text: localizeMessage(service.CONSENT_TEXT, requestLang(req)) });
}

export async function list(req: Request, res: Response) {
  const { items, meta, counts } = await service.listSubmissions(req.validatedQuery || {});
  sendSuccess(res, items, 200, { pagination: meta, counts });
}

export async function getOne(req: Request, res: Response) {
  sendSuccess(res, await service.getSubmission(id(req)));
}

export async function approve(req: Request, res: Response) {
  sendSuccess(res, await service.approveSubmission(id(req), actorOf(req), req.body));
}

export async function reject(req: Request, res: Response) {
  sendSuccess(res, await service.rejectSubmission(id(req), actorOf(req), req.body));
}

export async function requestChanges(req: Request, res: Response) {
  sendSuccess(res, await service.requestSubmissionChanges(id(req), actorOf(req), req.body));
}

export async function notes(req: Request, res: Response) {
  sendSuccess(res, await service.updateNotes(id(req), req.body.notes));
}

export async function convert(req: Request, res: Response) {
  sendSuccess(res, await service.convertToArticle(id(req), actorOf(req), req.body), 201);
}
