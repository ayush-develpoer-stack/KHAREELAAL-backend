import mongoose from 'mongoose';
import { env } from './env';
import { logger } from '../utils/logger';

// Operator injection ($gt, $where…) is prevented upstream: every request body/query/param is
// parsed by a Zod schema into primitive types, and Express 5's "simple" query parser never
// produces nested objects. strictQuery drops filter keys that aren't in the schema.
mongoose.set('strictQuery', true);

let listenersAttached = false;
let connecting: Promise<typeof mongoose> | null = null;

/** Host/port and database of a connection string, without user name or password. */
export function describeMongoUri(uri: string): string {
  try {
    const u = new URL(uri.replace(/^mongodb(\+srv)?:\/\//, 'http://'));
    return `${u.host}${u.pathname && u.pathname !== '/' ? u.pathname : ''}`;
  } catch {
    return 'the configured MONGODB_URI';
  }
}

/** A short, actionable explanation for the usual connection failures. */
export function explainMongoError(err: unknown, uri: string): string {
  const msg = String((err as Error)?.message || err);
  const where = describeMongoUri(uri);
  if (/ECONNREFUSED/.test(msg)) {
    return `Nothing is listening at ${where}: MongoDB is not running. Start it with .\\start-dev.ps1 (or "docker compose up -d mongo", or the MongoDB Windows service), or use "npm run dev:memory".`;
  }
  if (/ENOTFOUND|EAI_AGAIN|querySrv/.test(msg)) return `The MongoDB host in MONGODB_URI (${where}) cannot be resolved. Check the address and your network.`;
  if (/Authentication failed|bad auth|auth failed/i.test(msg)) return `MongoDB rejected the user name or password in MONGODB_URI (${where}).`;
  if (/IP.*whitelist|not authorized|Could not connect to any servers/i.test(msg)) return `MongoDB at ${where} refused the connection (for Atlas: allow this machine's IP address).`;
  return `Could not connect to MongoDB at ${where}: ${msg}`;
}

function attachListeners() {
  if (listenersAttached) return;
  listenersAttached = true;
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'));
  mongoose.connection.on('reconnected', () => logger.info('MongoDB reconnected'));
  mongoose.connection.on('error', (err) => logger.error(`MongoDB error: ${(err as Error).message}`));
}

/**
 * Connects once (concurrent callers share the same attempt). With `retry`, keeps trying with a
 * growing delay so a dev server started before MongoDB comes up by itself instead of exiting.
 * `maxAttempts: 0` means retry forever.
 */
export async function connectDatabase(
  uri: string = env.MONGODB_URI,
  { retry = false, maxAttempts = 0 }: { retry?: boolean; maxAttempts?: number } = {},
): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1) return mongoose;
  if (connecting) return connecting;

  connecting = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await mongoose.connect(uri, { autoIndex: true, serverSelectionTimeoutMS: retry ? 5000 : 15000 });
        attachListeners(); // after the first success, so failed attempts don't log twice
        logger.info(`MongoDB connected (${mongoose.connection.name} at ${describeMongoUri(uri).split('/')[0]})`);
        return mongoose;
      } catch (err) {
        const explanation = explainMongoError(err, uri);
        if (!retry || (maxAttempts > 0 && attempt >= maxAttempts)) throw new Error(explanation, { cause: err });
        const delay = Math.min(30_000, 2_000 * attempt);
        logger.warn(`${explanation} Retrying in ${Math.round(delay / 1000)} s (attempt ${attempt}${maxAttempts ? `/${maxAttempts}` : ''})…`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  })();
  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
}

export function isDatabaseReady(): boolean {
  return mongoose.connection.readyState === 1;
}
