import { Router } from 'express';
import * as ctrl from '../controllers/seo.controller';

const router = Router();

router.get('/sitemap', ctrl.sitemap);
router.get('/news-sitemap', ctrl.newsSitemap);
router.get('/feed', ctrl.feed);

export default router;
