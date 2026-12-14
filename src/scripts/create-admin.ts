/**
 * Create the first (or an additional) Super Admin / Admin, or reset a forgotten admin password.
 * Never deletes or silently overwrites anyone.
 *
 *   npm run admin:create                                  # asks for email, name and password
 *   npm run admin:create -- --email you@site.in --name "Your Name" [--role admin]
 *   npm run admin:create -- --email you@site.in --reset-password
 *   npm run admin:create -- --from-env-file .env      # use ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME from that file
 *
 * The account is created (or reset) with a TEMPORARY password: mustChangePassword is set, so after the
 * first sign-in the dashboard allows nothing but changing it.
 *
 * The password is typed at a hidden prompt, or (for automation) read from the environment
 * variable NEW_ADMIN_PASSWORD. It is never accepted as a command-line argument, so it does not
 * end up in shell history or process listings.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import dotenv from 'dotenv';
import { z } from 'zod';
import { connectDatabase, disconnectDatabase } from '../config/db';
import { SUPER_ADMIN_ROLE } from '../config/permissions';
import { UserModel } from '../models/User';
import { hashPassword } from '../services/auth.service';
import { ensureRbacBootstrap } from '../services/rbac.service';
import { passwordSchema } from '../validators/auth.validator';

type Args = { email?: string; name?: string; role: string; reset: boolean; envFile?: string };

function parseArgs(argv: string[]): Args {
  const out: Args = { role: SUPER_ADMIN_ROLE, reset: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--email') out.email = argv[++i];
    else if (a === '--name') out.name = argv[++i];
    else if (a === '--role') out.role = String(argv[++i] || '').toLowerCase();
    else if (a === '--reset-password') out.reset = true;
    else if (a === '--from-env-file') out.envFile = argv[++i];
    else if (a === '--password') throw new Error('Do not pass the password as an argument. Use the hidden prompt or NEW_ADMIN_PASSWORD.');
    else if (a === '--help' || a === '-h') {
      console.log('Usage: npm run admin:create -- [--email EMAIL] [--name NAME] [--role super_admin|admin] [--reset-password] [--from-env-file .env]');
      process.exit(0);
    }
  }
  if (![SUPER_ADMIN_ROLE, 'admin'].includes(out.role)) throw new Error('--role must be super_admin or admin');
  return out;
}

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Echo nothing while the password is typed.
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
        if (s.includes(question)) process.stdout.write(question);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

let filePassword: string | undefined;

async function readPassword(): Promise<string> {
  if (filePassword) return filePassword;
  const fromEnv = process.env.NEW_ADMIN_PASSWORD;
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) throw new Error('No terminal for a hidden prompt: set NEW_ADMIN_PASSWORD instead.');
  const first = await ask('Password (min 10 chars, letters + digits): ', true);
  const second = await ask('Repeat password: ', true);
  if (first !== second) throw new Error('The passwords do not match.');
  return first;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.envFile) {
    // Read the admin settings from a specific env file (e.g. .env when .env.development has placeholders).
    const file = path.resolve(__dirname, '..', '..', args.envFile);
    if (!fs.existsSync(file)) throw new Error(`${args.envFile} not found in backend/`);
    const vars = dotenv.parse(fs.readFileSync(file));
    if (!vars.ADMIN_EMAIL || !vars.ADMIN_PASSWORD) throw new Error(`${args.envFile} has no ADMIN_EMAIL / ADMIN_PASSWORD`);
    args.email = args.email || vars.ADMIN_EMAIL;
    args.name = args.name || vars.ADMIN_NAME;
    filePassword = vars.ADMIN_PASSWORD;
  }
  const interactive = Boolean(process.stdin.isTTY);
  const email = z
    .string()
    .trim()
    .toLowerCase()
    .email('Enter a valid email address')
    .parse(args.email || (interactive ? await ask('Admin email: ') : ''));

  await connectDatabase();
  await ensureRbacBootstrap();
  const existing = await UserModel.findOne({ email }).select('+passwordHash');

  if (existing && !args.reset) {
    throw new Error(`A user with ${email} already exists (role: ${existing.role}). Nothing was changed. To set a new password for it, add --reset-password.`);
  }
  if (!existing && args.reset) throw new Error(`No user with ${email} exists. Run without --reset-password to create one.`);

  const parsed = passwordSchema.safeParse(await readPassword());
  if (!parsed.success) throw new Error(`Password rejected: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  const passwordHash = await hashPassword(parsed.data);

  if (existing) {
    // Reset: new password, unlock, re-activate and sign out every existing session. Role is kept.
    await UserModel.updateOne(
      { _id: existing._id },
      { $set: { passwordHash, failedLoginAttempts: 0, isActive: true, mustChangePassword: true }, $unset: { lockUntil: 1 }, $inc: { tokenVersion: 1 } },
    );
    console.log(`Password reset for ${email} (role: ${existing.role}). Other sessions were signed out. It must be changed at the next sign-in.`);
    return;
  }

  const name = (args.name || (interactive ? await ask('Full name: ') : '') || 'Administrator').slice(0, 100);
  if (name.trim().length < 2) throw new Error('Name must be at least 2 characters.');
  await UserModel.create({ name, email, role: args.role, passwordHash, isActive: true, mustChangePassword: true });
  console.log(`Created ${args.role} ${email}. Sign in at the admin dashboard (/login); the temporary password must be changed at first sign-in.`);
}

main()
  .then(() => disconnectDatabase())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(`admin:create failed: ${err instanceof z.ZodError ? err.issues.map((i) => i.message).join('; ') : (err as Error).message}`);
    await disconnectDatabase().catch(() => undefined);
    process.exit(1);
  });
