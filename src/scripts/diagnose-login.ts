/**
 * Explains why an admin login fails, without printing any secret.
 *   npm run diagnose:login                         # uses the env the running backend uses
 *   npm run diagnose:login -- --env-file .env      # checks ADMIN_EMAIL / ADMIN_PASSWORD from one file,
 *                                                  # against the database the running backend uses
 * Prints only yes/no facts and non-secret values (email masked, role, counts).
 */
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { env } from '../config/env';
import { connectDatabase, describeMongoUri, disconnectDatabase } from '../config/db';
import { UserModel } from '../models/User';
import { passwordSchema } from '../validators/auth.validator';

const mask = (email: string) => email.replace(/^(.).*(@.*)$/, '$1***$2');

async function main() {
  const root = path.resolve(__dirname, '..', '..');
  const argIdx = process.argv.indexOf('--env-file');
  const envFile = argIdx > -1 ? process.argv[argIdx + 1] : undefined;

  const files = ['.env.development.local', '.env.development', '.env.local', '.env'].filter((f) => fs.existsSync(path.join(root, f)));
  console.log(`env files present (loaded in this order, first non-empty value wins): ${files.join(', ') || 'none'}`);
  console.log(`MONGODB_URI used by the backend: ${describeMongoUri(env.MONGODB_URI)}`);

  let adminEmail = env.ADMIN_EMAIL;
  let adminPassword = env.ADMIN_PASSWORD;
  if (envFile) {
    const file = path.resolve(root, envFile);
    if (!fs.existsSync(file)) throw new Error(`${envFile} not found in backend/`);
    const vars = dotenv.parse(fs.readFileSync(file));
    adminEmail = vars.ADMIN_EMAIL;
    adminPassword = vars.ADMIN_PASSWORD;
    const effective = (env.ADMIN_EMAIL || '').trim().toLowerCase();
    console.log(`checking ADMIN_* from ${envFile}; same email as the effective env: ${Boolean(adminEmail) && adminEmail!.trim().toLowerCase() === effective}`);
  }
  console.log(`ADMIN_EMAIL set: ${Boolean(adminEmail)}${adminEmail ? ` (${mask(adminEmail.trim().toLowerCase())})` : ''}; ADMIN_PASSWORD set: ${Boolean(adminPassword)}`);
  if (adminEmail && adminEmail !== adminEmail.trim().toLowerCase()) console.log('note: ADMIN_EMAIL has spaces or capitals; login normalises emails to trimmed lower case');
  if (adminPassword) {
    const policy = passwordSchema.safeParse(adminPassword);
    console.log(`ADMIN_PASSWORD meets the password policy (10+ chars, letters and digits): ${policy.success}`);
  }

  await connectDatabase();
  const users = await UserModel.find().select('+passwordHash +failedLoginAttempts +lockUntil').lean();
  const real = users.filter((u) => !(u as { isTestData?: boolean }).isTestData);
  console.log(`users in database: ${users.length} (${users.length - real.length} development test users not listed)`);
  for (const u of real) {
    const hash = String(u.passwordHash || '');
    console.log(`- ${mask(u.email)} role=${u.role} active=${u.isActive} failedAttempts=${u.failedLoginAttempts ?? 0} locked=${Boolean(u.lockUntil && new Date(u.lockUntil) > new Date())} bcryptHash=${/^\$2[aby]\$\d{2}\$/.test(hash)}`);
  }
  if (adminEmail) {
    const u = users.find((x) => x.email === adminEmail!.trim().toLowerCase());
    console.log(`configured ADMIN_EMAIL exists in database: ${Boolean(u)}`);
    if (u) console.log(`  role=${u.role} active=${u.isActive}`);
    if (u && adminPassword) console.log(`configured ADMIN_PASSWORD matches that user's hash: ${await bcrypt.compare(adminPassword, String(u.passwordHash))}`);
  }
}

main()
  .catch((e) => console.error('diagnose failed:', (e as Error).message))
  .finally(() => disconnectDatabase().then(() => process.exit(0)));
