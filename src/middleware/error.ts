import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';
import { localizeMessage, requestLang } from '../utils/i18n';
import { logger } from '../utils/logger';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(ApiError.notFound(`मार्ग नहीं मिला: ${req.method} ${req.originalUrl}`));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  let error: ApiError;

  if (err instanceof ApiError) {
    error = err;
  } else if (err instanceof multer.MulterError) {
    error = new ApiError(
      400,
      err.code === 'LIMIT_FILE_SIZE' ? `फ़ाइल बहुत बड़ी है (अधिकतम ${env.MAX_UPLOAD_MB}MB)` : 'फ़ाइल अपलोड अमान्य है',
      err.code,
    );
  } else if (err instanceof mongoose.Error.ValidationError) {
    error = ApiError.badRequest(
      'डेटा सत्यापन विफल',
      Object.values(err.errors).map((e) => ({ path: e.path, message: e.message })),
    );
  } else if (err instanceof mongoose.Error.CastError) {
    error = ApiError.badRequest(`अमान्य मान: ${err.path}`);
  } else if (typeof err === 'object' && err && (err as { code?: number }).code === 11000) {
    const fields = Object.keys((err as { keyValue?: object }).keyValue || {});
    error = ApiError.conflict(`यह ${fields.join(', ') || 'मान'} पहले से मौजूद है`, 'DUPLICATE', { fields });
  } else if (err instanceof SyntaxError && 'body' in err) {
    error = ApiError.badRequest('अमान्य JSON');
  } else if (typeof err === 'object' && err && (err as { type?: string }).type === 'entity.too.large') {
    error = new ApiError(413, 'अनुरोध बहुत बड़ा है', 'PAYLOAD_TOO_LARGE');
  } else {
    logger.error(`Unhandled error on ${req.method} ${req.originalUrl}`, err);
    error = new ApiError(500, 'सर्वर त्रुटि। कृपया बाद में पुनः प्रयास करें।', 'INTERNAL_ERROR');
  }

  if (error.statusCode >= 500 && !(err instanceof ApiError)) {
    /* already logged */
  } else if (error.statusCode >= 500) {
    logger.error(`${error.code} on ${req.method} ${req.originalUrl}: ${error.message}`);
  }

  // Public messages are Hindi in the source; the English website asks for English (X-Client-Lang: en).
  const lang = requestLang(req);
  const details =
    lang === 'en' && Array.isArray(error.details)
      ? error.details.map((d) =>
          d && typeof d === 'object' && typeof (d as { message?: unknown }).message === 'string'
            ? { ...d, message: localizeMessage((d as { message: string }).message, lang) }
            : d,
        )
      : error.details;

  res.status(error.statusCode).json({
    success: false,
    error: {
      code: error.code,
      message: localizeMessage(error.message, lang),
      ...(details !== undefined ? { details } : {}),
      ...(!env.isProduction && !(err instanceof ApiError) && err instanceof Error ? { debug: err.message } : {}),
    },
  });
}
