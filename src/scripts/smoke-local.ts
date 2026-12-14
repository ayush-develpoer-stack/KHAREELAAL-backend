/**
 * Runs tests/local-smoke.mjs as an admin from the backend env, without the password ever being printed.
 *   npm run test:local:env                         # ADMIN_EMAIL / ADMIN_PASSWORD as the backend loads them
 *   npm run test:local:env -- --env-file .env      # ADMIN_EMAIL / ADMIN_PASSWORD from that one file
 * With --env-file the account must be a super admin (checked by the test).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { env } from '../config/env';

const root = path.join(__dirname, '..', '..');
const idx = process.argv.indexOf('--env-file');
let email = env.ADMIN_EMAIL;
let password = env.ADMIN_PASSWORD;
let expectRole: string | undefined;
if (idx > -1) {
  const file = path.resolve(root, process.argv[idx + 1] || '');
  if (!fs.existsSync(file)) {
    console.error(`${process.argv[idx + 1]} not found in backend/`);
    process.exit(2);
  }
  const vars = dotenv.parse(fs.readFileSync(file));
  email = vars.ADMIN_EMAIL;
  password = vars.ADMIN_PASSWORD;
  expectRole = 'super_admin';
}
if (!email || !password) {
  console.error('ADMIN_EMAIL / ADMIN_PASSWORD are not set; use SMOKE_EMAIL / SMOKE_PASSWORD with npm run test:local.');
  process.exit(2);
}
const r = spawnSync(process.execPath, [path.join(root, 'tests', 'local-smoke.mjs')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    SMOKE_EMAIL: email.trim(),
    SMOKE_PASSWORD: password,
    SMOKE_MONGO_URI: process.env.SMOKE_MONGO_URI || env.MONGODB_URI,
    ...(expectRole ? { SMOKE_EXPECT_ROLE: expectRole } : {}),
  },
});
process.exit(r.status ?? 1);
