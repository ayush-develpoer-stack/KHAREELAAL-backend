/**
 * Starts the API against a throwaway in-memory MongoDB (nothing is written to disk and
 * the dev database in .data/ is never touched). Used by `npm run test:isolated`.
 * All configuration comes from the environment set by tests/run-isolated.mjs.
 */
import { MongoMemoryServer } from 'mongodb-memory-server';

async function main() {
  // Generous timeout: the first start on Windows (antivirus, OneDrive) can take a while.
  const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120_000 } });
  process.env.MONGODB_URI = mongo.getUri('newsportal_test');
  // Throwaway local URI (no credentials) so the test suites can arrange database-only state.
  console.log(`[test-server] mongo ${process.env.MONGODB_URI}`);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { connectDatabase } = require('../config/db') as typeof import('../config/db');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { runSeed } = require('./seed') as typeof import('./seed');
  await connectDatabase();
  await runSeed();
  require('../server');
  const stop = () => void mongo.stop().finally(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error('[test-server] failed', err);
  process.exit(1);
});
