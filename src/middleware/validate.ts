import type { NextFunction, Request, Response } from 'express';
import { z, type ZodType } from 'zod';
import { ApiError } from '../utils/ApiError';

interface Schemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Parsed & validated query (Express 5 makes req.query read-only). */
      validatedQuery?: any;
    }
  }
}

function formatIssues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/** Validates and coerces request input. Parsed values replace req.body / req.params; query goes to req.validatedQuery. */
export function validate(schemas: Schemas) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (schemas.params) {
      const r = schemas.params.safeParse(req.params);
      if (!r.success) return next(ApiError.badRequest('अमान्य URL पैरामीटर', formatIssues(r.error)));
      req.params = r.data as Request['params'];
    }
    if (schemas.query) {
      const r = schemas.query.safeParse(req.query);
      if (!r.success) return next(ApiError.badRequest('अमान्य क्वेरी', formatIssues(r.error)));
      req.validatedQuery = r.data;
    }
    if (schemas.body) {
      const r = schemas.body.safeParse(req.body ?? {});
      if (!r.success) return next(ApiError.badRequest('कृपया फ़ॉर्म की त्रुटियाँ ठीक करें', formatIssues(r.error)));
      req.body = r.data;
    }
    next();
  };
}

export const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'अमान्य ID');
export const idParams = z.object({ id: objectId });
