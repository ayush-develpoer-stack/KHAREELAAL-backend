import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import { uploadsRoot } from './services/localStorage.service';
import helmet from 'helmet';
import { env, SERVICE_NAME } from './config/env';
import { csrfProtection } from './middleware/csrf';
import { errorHandler, notFoundHandler } from './middleware/error';
import { apiLimiter } from './middleware/rateLimit';
import apiRoutes from './routes';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  // Behind Next.js rewrites / a reverse proxy: trust the configured number of hops for req.ip.
  app.set('trust proxy', env.TRUST_PROXY);
  app.set('query parser', 'simple');

  app.use(
    helmet({
      // JSON API: lock everything down; the frontend sets its own page CSP.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );
  app.use(
    cors({
      origin(origin, cb) {
        // Server-to-server calls (Next.js SSR) have no Origin header.
        if (!origin || env.allowedOrigins.includes(origin.replace(/\/$/, ''))) return cb(null, true);
        cb(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Client-Lang'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(cookieParser());

  // Keep-alive / uptime probe for free external schedulers (cron-job.org every 10–14 min keeps the Render free
  // instance awake). No secret, no database, no work, no rate limit: always a tiny 200.
  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ status: 'ok', time: new Date().toISOString() });
  });

  app.use('/api', apiLimiter, csrfProtection, apiRoutes);

  // Development only: read-only local image store (uploads without Cloudinary, demo images).
  if (env.serveLocalUploads) {
    app.use(
      '/uploads',
      (_req, res, next) => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        next();
      },
      express.static(uploadsRoot(), { index: false, dotfiles: 'deny', fallthrough: true, maxAge: '1h' }),
    );
  }

  app.get('/', (_req, res) => {
    res.json({ success: true, data: { service: SERVICE_NAME, status: 'running', health: '/api/health' } });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
