import { Router } from 'express';
import { isDatabaseReady } from '../config/db';
import { env, SERVICE_NAME } from '../config/env';
import adsRoutes from './ads.routes';
import aiRoutes from './ai.routes';
import articleRoutes from './article.routes';
import authRoutes from './auth.routes';
import authorRoutes from './author.routes';
import categoryRoutes from './category.routes';
import { analyticsRouter, dashboardRouter, moderationRouter, notificationRouter, reportRouter } from './insights.routes';
import mediaRoutes from './media.routes';
import newsletterRoutes from './newsletter.routes';
import newsAutomationRoutes from './newsAutomation.routes';
import socialRoutes from './social.routes';
import { permissionRouter, roleRouter } from './role.routes';
import schedulerRoutes from './scheduler.routes';
import seoRoutes from './seo.routes';
import settingsRoutes from './settings.routes';
import submissionRoutes from './submission.routes';
import tagRoutes from './tag.routes';
import userRoutes from './user.routes';

const router = Router();

/** Liveness + readiness. Never includes connection strings, hosts or credentials. */
router.get('/health', (_req, res) => {
  const db = isDatabaseReady();
  res.set('Cache-Control', 'no-store');
  res.status(db ? 200 : 503).json({
    success: db,
    data: {
      service: SERVICE_NAME,
      status: db ? 'ok' : 'degraded',
      database: db ? 'connected' : 'disconnected',
      environment: env.NODE_ENV,
      uptimeSeconds: Math.round(process.uptime()),
      time: new Date().toISOString(),
    },
  });
});

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/roles', roleRouter);
router.use('/permissions', permissionRouter);
router.use('/articles', articleRoutes);
router.use('/categories', categoryRoutes);
router.use('/tags', tagRoutes);
router.use('/authors', authorRoutes);
router.use('/media', mediaRoutes);
router.use('/ai', aiRoutes);
router.use('/submissions', submissionRoutes);
router.use('/moderation', moderationRouter);
router.use('/analytics', analyticsRouter);
router.use('/reports', reportRouter);
router.use('/dashboard', dashboardRouter);
router.use('/newsletter', newsletterRoutes);
router.use('/notifications', notificationRouter);
router.use('/scheduler', schedulerRoutes);
router.use('/settings', settingsRoutes);
router.use('/seo', seoRoutes);
router.use('/ads', adsRoutes);
router.use('/news-automation', newsAutomationRoutes);
router.use('/social', socialRoutes);

export default router;
