/**
 * Local development without installing MongoDB:
 *   npm run dev:memory
 * Starts an embedded MongoDB (mongodb-memory-server) whose data is persisted to
 * backend/.data/mongo, so drafts and scheduled jobs survive restarts. It then seeds
 * the database and starts the API. Development only; production must use MONGODB_URI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';

async function main() {
  const dbPath = path.resolve(__dirname, '..', '..', '.data', 'mongo');
  fs.mkdirSync(dbPath, { recursive: true });
  const mongo = await MongoMemoryServer.create({
    instance: { dbPath, storageEngine: 'wiredTiger', port: Number(process.env.DEV_MONGO_PORT || 27027) },
  });
  process.env.MONGODB_URI = mongo.getUri('newsportal');
  console.log(`[dev-memory-db] Embedded MongoDB at ${process.env.MONGODB_URI} (data: ${dbPath})`);

  const stop = async () => {
    await mongo.stop({ doCleanup: false, force: false }).catch(() => undefined);
  };
  process.on('exit', () => void stop());

  // Import after MONGODB_URI is set: env is validated at import time.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { connectDatabase } = require('../config/db') as typeof import('../config/db');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { runSeed } = require('./seed') as typeof import('./seed');
  await connectDatabase();
  await runSeed();
  require('../server');
}

main().catch((err) => {
  console.error('[dev-memory-db] failed', err);
  process.exit(1);
});
