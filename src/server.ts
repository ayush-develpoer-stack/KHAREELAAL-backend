import type { Server } from 'node:http';
import { env } from './config/env';
import { connectDatabase, disconnectDatabase } from './config/db';
import { createApp } from './app';
import { runStartupMigrations } from './services/migration.service';
import { startScheduler, stopScheduler } from './services/scheduler.service';
import { startNewsWorker, stopNewsWorker } from './services/newsAutomation/worker';
import { startSocialWorker, stopSocialWorker } from './services/social/social.service';
import { logger } from './utils/logger';

let server: Server | null = null;
let shuttingDown = false;

/**
 * Startup order: database first, then migrations, then HTTP. Express only listens once MongoDB
 * is connected, so the API never serves requests it cannot answer.
 *
 * Development keeps retrying the database connection (start MongoDB whenever you like and the
 * API comes up by itself; `tsx watch` would otherwise sit dead until the next file change).
 * Production gives up after a few attempts so the host's restart policy takes over.
 */
async function main() {
  await connectDatabase(env.MONGODB_URI, { retry: true, maxAttempts: env.isProduction ? 5 : 0 });
  if (shuttingDown) return;
  await runStartupMigrations();
  const app = createApp();

  server = app.listen(env.PORT);
  // Keep idle connections open longer than the Next.js proxy / load balancer reuses them (Node's 5 s
  // default caused occasional ECONNRESET → 500 on proxied /api calls). headersTimeout must exceed it.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on('listening', () => {
    logger.info(`API listening on http://localhost:${env.PORT} (${env.NODE_ENV}) · health: http://127.0.0.1:${env.PORT}/api/health`);
    logger.info(`AI: ${env.openRouterConfigured ? `enabled (${env.OPENROUTER_MODEL})` : 'not configured'} · Cloudinary: ${env.cloudinaryConfigured ? 'enabled' : 'not configured'} · Email: ${env.resendConfigured ? 'enabled' : 'not configured'}`);
    startScheduler();
    startNewsWorker();
    // Sends approved social posts every minute (cheap no-op when nothing is queued).
    if (env.NEWS_AUTOMATION_WORKER_ENABLED) startSocialWorker();
  });
  server.on('error', async (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`Port ${env.PORT} is already in use — another backend is probably running. Stop it (.\\stop-dev.ps1 or close its terminal) or set PORT.`);
    } else {
      logger.error(`HTTP server error: ${err.message}`);
    }
    await disconnectDatabase().catch(() => undefined);
    process.exit(1);
  });
}

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down…`);
  stopScheduler();
  stopNewsWorker();
  stopSocialWorker();
  const finish = async (code: number) => {
    await disconnectDatabase().catch(() => undefined);
    process.exit(code);
  };
  // Force-exit if open connections keep the server from closing.
  setTimeout(() => process.exit(1), 10_000).unref();
  if (server) server.close(() => void finish(0));
  else void finish(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// Ctrl+Break / closing the console window on Windows.
process.on('SIGBREAK', () => shutdown('SIGBREAK'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
process.on('unhandledRejection', (reason) => logger.error('Unhandled promise rejection', reason));
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception, exiting', err);
  void disconnectDatabase().finally(() => process.exit(1));
});

main().catch(async (err) => {
  logger.error(`Failed to start the API: ${(err as Error).message}`);
  await disconnectDatabase().catch(() => undefined);
  process.exit(1);
});
