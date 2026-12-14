import { sendSuccess } from '../utils/response';
import { env } from '../config/env';
import { Router } from 'express';
import * as ctrl from '../controllers/settings.controller';
import { requireAuth, requireAnyPermission } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { settingsSchema } from '../validators/taxonomy.validator';

const router = Router();

router.get('/public', ctrl.getPublicSettings);
router.get('/', requireAuth, ctrl.getSettings);
/** Which external services are set up, so the dashboard can say "not configured: add X to backend/.env". No secrets. */
router.get('/integrations', requireAuth, (_req, res) => {
  sendSuccess(res, {
    ai: { configured: env.openRouterConfigured, envVars: ['OPENROUTER_API_KEY'], model: env.OPENROUTER_MODEL },
    email: { configured: env.resendConfigured, envVars: ['RESEND_API_KEY', 'NEWSLETTER_FROM_EMAIL'] },
    images: {
      configured: env.cloudinaryConfigured,
      envVars: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
      provider: env.cloudinaryConfigured ? 'cloudinary' : env.localUploadsEnabled ? 'local' : 'none',
    },
  });
});
router.put('/', requireAuth, requireAnyPermission('settings.manage', 'seo.manage'), validate({ body: settingsSchema }), ctrl.updateSettings);

export default router;
