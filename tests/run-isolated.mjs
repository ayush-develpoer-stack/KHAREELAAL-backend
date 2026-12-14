import os from 'node:os';
/**
 * Runs every API test suite against a fresh, isolated backend:
 *   - in-memory MongoDB (discarded afterwards; your dev data is never touched),
 *   - local stubs instead of OpenRouter and Resend (no real AI calls, no real emails),
 *   - no Cloudinary (uploads report "not configured").
 *
 *   npm run test:isolated
 */
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const API_PORT = Number(process.env.TEST_API_PORT || 5055);
const STUB_PORT = Number(process.env.TEST_STUB_PORT || 5056);
const ADMIN_EMAIL = 'superadmin@test.local';
const ADMIN_PASSWORD = 'TestPassw0rd!x';

/* ---------- stubs ---------- */
const sentEmails = [];
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function aiReply(messages) {
  const system = messages[0]?.content || '';
  const user = messages.at(-1)?.content || '';
  if (system.includes('screen news tips')) {
    const risky = /RISKY/.test(user);
    return {
      riskScore: risky ? 85 : 10,
      outcome: risky ? 'high_risk' : 'safe',
      issues: risky ? [{ type: 'defamation', severity: 'high', detail: 'व्यक्ति पर बिना प्रमाण आरोप' }] : [],
      verificationWarnings: ['स्थानीय प्रशासन से पुष्टि करें'],
      recommendedAction: risky ? 'स्वतंत्र पुष्टि आवश्यक' : 'सामान्य समीक्षा',
      summary: 'सारांश',
    };
  }
  if (system.includes('translate Hindi news')) {
    return {
      title: 'New bus service starts in Bhopal for test',
      subtitle: 'Test subtitle',
      excerpt: 'Short English summary.',
      body: [{ type: 'paragraph', text: 'This is the English translation of the test article. It has enough words to pass the minimum length check.' }],
      seoTitle: 'Bhopal bus service',
      metaDescription: 'English meta description for the test article.',
      socialDescription: 'Social text',
      notes: [],
    };
  }
  return {
    headline: 'परीक्षण: जल आपूर्ति का नया समय तय',
    alternativeHeadlines: ['विकल्प 1'],
    subtitle: 'उप-शीर्षक',
    excerpt: 'सार',
    body: [{ type: 'paragraph', text: 'नगर निगम ने जल आपूर्ति का नया समय तय किया है [पुष्टि करें: समय]। यह परीक्षण के लिए पर्याप्त लंबा पाठ है।' }],
    seoTitle: 'जल आपूर्ति',
    metaDescription: 'मेटा',
    focusKeyword: 'जल आपूर्ति',
    tags: ['जल'],
    slug: 'water-supply-test',
    socialDescription: 'सोशल',
    missingInformation: ['समय'],
    verificationNotes: ['स्रोत जाँचें'],
    value: 'नया शीर्षक परीक्षण के लिए',
  };
}
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let data = {};
    try {
      data = body ? JSON.parse(body) : {};
    } catch {
      return json(res, 400, { message: 'bad json' });
    }
    if (req.url === '/v1/chat/completions') {
      return json(res, 200, { model: 'stub/model', choices: [{ message: { content: JSON.stringify(aiReply(data.messages)) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } });
    }
    if (req.url === '/emails') {
      sentEmails.push(data);
      return json(res, 200, { id: `em_${sentEmails.length}` });
    }
    if (req.url === '/emails/batch') {
      sentEmails.push(...data);
      return json(res, 200, { data: data.map((_, i) => ({ id: `em_b_${sentEmails.length}_${i}` })) });
    }
    // Lets the test suites read what was "sent".
    if (req.url === '/__emails') return json(res, 200, sentEmails);
    json(res, 404, { message: 'not found' });
  });
});

/* ---------- run ---------- */
function run(cmd, args, env) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit', shell: process.platform === 'win32' });
    p.on('exit', (code) => resolve(code ?? 1));
  });
}

async function waitForHealth(url, ms = 180_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));
const serverEnv = {
  NODE_ENV: 'test',
  PORT: String(API_PORT),
  JWT_SECRET: 'test-secret-that-is-definitely-long-enough-1234567890',
  FRONTEND_URL: 'http://localhost:3000',
  ADMIN_URL: 'http://localhost:3001',
  ADMIN_NAME: 'Test Super Admin',
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  OPENROUTER_API_KEY: 'stub-key',
  OPENROUTER_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
  RESEND_API_KEY: 'stub-key',
  RESEND_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
  RESEND_MIN_INTERVAL_MS: '100',
  NEWSLETTER_FROM_EMAIL: 'news@test.local',
  CLOUDINARY_CLOUD_NAME: '',
  CLOUDINARY_API_KEY: '',
  CLOUDINARY_API_SECRET: '',
  SCHEDULER_INTERVAL_MS: '5000',
  TRUST_PROXY: '0',
  // Exercise the development local-disk image store (Cloudinary is empty here) in a throwaway folder.
  LOCAL_UPLOADS_ENABLED: 'true',
  LOCAL_UPLOADS_DIR: path.join(os.tmpdir(), `khareelaal-test-uploads-${process.pid}`),
  PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
};
// A server left over from an aborted run would silently answer instead of a fresh one.
if (await fetch(`http://127.0.0.1:${API_PORT}/api/health`).then(() => true, () => false)) {
  console.error(`Port ${API_PORT} is already in use (a leftover test server?). Stop it or set TEST_API_PORT.`);
  process.exit(1);
}
const server = spawn('npx', ['tsx', 'src/scripts/test-server.ts'], { cwd: root, env: { ...process.env, ...serverEnv }, stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' });
let testMongoUri = '';
server.stdout.on('data', (d) => {
  const m = String(d).match(/\[test-server\] mongo (mongodb:\/\/\S+)/);
  if (m) testMongoUri = m[1];
  if (process.env.TEST_VERBOSE) process.stdout.write(d);
});

let code = 1;
try {
  if (!(await waitForHealth(`http://127.0.0.1:${API_PORT}/api/health`))) throw new Error('API did not start');
  const testEnv = { E2E_API_URL: `http://127.0.0.1:${API_PORT}`, E2E_EMAIL: ADMIN_EMAIL, E2E_PASSWORD: ADMIN_PASSWORD, E2E_STUB_URL: `http://127.0.0.1:${STUB_PORT}`, E2E_ORIGIN: 'http://localhost:3001', E2E_MONGO_URI: testMongoUri, E2E_JWT_SECRET: serverEnv.JWT_SECRET };
  const a = await run('node', ['tests/e2e.mjs'], testEnv);
  const b = await run('node', ['tests/workflow.e2e.mjs'], testEnv);
  code = a || b;
  console.log(`\n=== Suites: e2e ${a === 0 ? 'PASSED' : 'FAILED'}, workflow ${b === 0 ? 'PASSED' : 'FAILED'} ===`);
} catch (err) {
  console.error(err);
} finally {
  // On Windows the child is a cmd.exe shell: kill its whole tree synchronously *before* the shell
  // itself, otherwise the node/mongod grandchildren are orphaned and keep the port.
  if (process.platform === 'win32' && server.pid) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  stub.close();
}
process.exit(code);
