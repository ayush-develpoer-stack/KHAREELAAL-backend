/**
 * npm run seed:demo-photos — attaches real (Unsplash) photographs to the existing fictional demo stories.
 * Idempotent; demo articles only; see demo-photos.ts for the rules.
 */
import { env } from '../config/env';
import { connectDatabase, describeMongoUri, disconnectDatabase } from '../config/db';
import { applyDemoPhotos } from './demo-photos';

const has = (flag: string) => process.argv.slice(2).includes(flag);

async function main() {
  if (env.isProduction) throw new Error('Refusing to run: NODE_ENV=production. Demo content is for development only.');
  const where = describeMongoUri(env.MONGODB_URI);
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(where) && !has('--allow-remote')) {
    throw new Error(`Refusing to run against a non-local database (${where.split('/')[0]}). Add --allow-remote only if intended.`);
  }
  await connectDatabase();
  console.log(`Database: ${where} · images: ${env.cloudinaryConfigured ? 'Cloudinary' : 'local uploads'}`);
  const r = await applyDemoPhotos();
  console.log(`Demo photos: ${r.applied} attached, ${r.kept} already had a photo, ${r.missing} article(s) not found (${r.defined} defined).`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase().then(() => process.exit(process.exitCode ?? 0)));
