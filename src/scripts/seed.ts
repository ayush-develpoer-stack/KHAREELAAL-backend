/**
 * Idempotent seed: categories, districts, website settings, a newsroom "desk" byline
 * and (optionally) the first admin user from ADMIN_EMAIL / ADMIN_PASSWORD.
 * Safe to run repeatedly: existing records are never overwritten.
 *
 *   npm run seed
 */
import { env } from '../config/env';
import { connectDatabase, disconnectDatabase } from '../config/db';
import { SUPER_ADMIN_ROLE } from '../config/permissions';
import { AuthorModel, CategoryModel, UserModel } from '../models';
import { ensureRbacBootstrap } from '../services/rbac.service';
import { hashPassword } from '../services/auth.service';
import { getSettings } from '../services/settings.service';
import { logger } from '../utils/logger';
import { CATEGORIES, DISTRICTS } from './seed-data';

export async function runSeed() {
  await ensureRbacBootstrap();
  let created = 0;
  for (const c of CATEGORIES) {
    const res = await CategoryModel.updateOne(
      { slug: c.slug },
      { $setOnInsert: { ...c, showInNav: true, showOnHome: Boolean(c.showOnHome), homeOrder: c.homeOrder ?? 100, isActive: true } },
      { upsert: true },
    );
    created += res.upsertedCount;
  }
  const jile = await CategoryModel.findOne({ slug: 'jile' }).lean();
  if (jile) {
    for (const [i, d] of DISTRICTS.entries()) {
      const res = await CategoryModel.updateOne(
        { slug: d.slug },
        { $setOnInsert: { ...d, parent: jile._id, isDistrict: true, showInNav: false, navOrder: 100 + i, isActive: true, description: `${d.name} जिले की ताज़ा खबरें।` } },
        { upsert: true },
      );
      created += res.upsertedCount;
    }
  }
  logger.info(`Seed: categories ready (${created} created)`);

  const settings = await getSettings();
  logger.info(`Seed: website settings ready (${settings.siteName})`);

  const desk = await AuthorModel.updateOne(
    { slug: 'news-desk' },
    { $setOnInsert: { name: `${settings.siteName} डेस्क`, slug: 'news-desk', designation: 'समाचार डेस्क', isDesk: true, isActive: true } },
    { upsert: true },
  );
  if (desk.upsertedCount) logger.info('Seed: newsroom desk byline created');

  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    const email = env.ADMIN_EMAIL.toLowerCase();
    if (!(await UserModel.exists({ email }))) {
      if (env.ADMIN_PASSWORD.length < 10) throw new Error('ADMIN_PASSWORD must be at least 10 characters');
      // The first account is the super admin; later accounts are created from the dashboard.
      const role = (await UserModel.exists({ role: SUPER_ADMIN_ROLE })) ? 'admin' : SUPER_ADMIN_ROLE;
      await UserModel.create({ name: env.ADMIN_NAME || 'Administrator', email, role, passwordHash: await hashPassword(env.ADMIN_PASSWORD) });
      logger.info(`Seed: ${role} user created (${email}). Remove ADMIN_PASSWORD from the environment now.`);
    } else {
      // The password is never changed here: an existing admin keeps the password it was created with.
      logger.info(`Seed: admin user already exists (${email}), unchanged`);
    }
  } else if (!(await UserModel.exists({ role: { $in: [SUPER_ADMIN_ROLE, 'admin'] } }))) {
    logger.warn('Seed: no admin user exists. Set ADMIN_EMAIL and ADMIN_PASSWORD and run the seed again.');
  }
}

if (require.main === module) {
  connectDatabase()
    .then(runSeed)
    .then(() => disconnectDatabase())
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('Seed failed', err);
      process.exit(1);
    });
}
