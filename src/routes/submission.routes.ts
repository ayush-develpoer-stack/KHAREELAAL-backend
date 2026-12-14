import { Router } from 'express';
import * as ctrl from '../controllers/submission.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { submissionLimiter, trackLimiter } from '../middleware/rateLimit';
import { submissionUpload, verifyOptionalImages } from '../middleware/upload';
import { idParams, validate } from '../middleware/validate';
import {
  approveSubmissionSchema,
  changesSubmissionSchema,
  convertSchema,
  createSubmissionSchema,
  notesSchema,
  rejectSubmissionSchema,
  resubmitSchema,
  submissionListQuery,
  trackQuery,
} from '../validators/submission.validator';

const router = Router();

/* ---- Public portal ---- */
router.get('/consent', ctrl.consentText);
router.post('/', submissionLimiter, submissionUpload.array('images', 4), verifyOptionalImages, validate({ body: createSubmissionSchema }), ctrl.create);
router.get('/track', trackLimiter, validate({ query: trackQuery }), ctrl.track);
// Resubmission needs the secret tracking token and is capped per submission, so the lighter limiter is enough.
router.post('/track/resubmit', trackLimiter, validate({ body: resubmitSchema }), ctrl.resubmit);

/* ---- Review queue (personal data: submissions.view required) ---- */
const params = validate({ params: idParams });
router.get('/', requireAuth, requirePermission('submissions.view'), validate({ query: submissionListQuery }), ctrl.list);
router.get('/:id', requireAuth, requirePermission('submissions.view'), params, ctrl.getOne);
const manage = [requireAuth, requirePermission('submissions.manage')];
router.post('/:id/approve', ...manage, validate({ params: idParams, body: approveSubmissionSchema }), ctrl.approve);
router.post('/:id/reject', ...manage, validate({ params: idParams, body: rejectSubmissionSchema }), ctrl.reject);
router.post('/:id/request-changes', ...manage, validate({ params: idParams, body: changesSubmissionSchema }), ctrl.requestChanges);
router.put('/:id/notes', ...manage, validate({ params: idParams, body: notesSchema }), ctrl.notes);
router.post('/:id/convert', ...manage, validate({ params: idParams, body: convertSchema }), ctrl.convert);

export default router;
