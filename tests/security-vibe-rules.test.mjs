import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

import { scanProject } from '../src/security/scanners.js';
import { auditBounds } from '../src/modules/security-mode.js';
import { formatSecurityToolFailure, resolveSecurityTool } from '../src/security/toolchain-resolver.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const configPath = join(repoRoot, 'src/security/rules/semgrep.yml');
const VIBE_RULE_IDS = [
  'orbit.security.supabase-service-role-client',
  'orbit.security.supabase-service-role-likely-browser',
  'orbit.security.public-env-secret',
  'orbit.security.ai-sdk-browser-flag',
  'orbit.security.ai-sdk-client-component',
  'orbit.security.jwt-none-algorithm',
  'orbit.security.web-storage-token',
  'orbit.security.js-sql-injection',
  'orbit.security.py-sql-injection',
  'orbit.security.js-ssrf',
  'orbit.security.py-ssrf',
  'orbit.security.js-open-redirect',
  'orbit.security.py-open-redirect',
  'orbit.security.js-jwt-decode-auth',
  'orbit.security.py-jwt-decode-auth',
];

const FIXTURES = {
  'supabase-use-client.pos.js': '"use client";\nimport { createClient } from "@supabase/supabase-js";\nexport const db = createClient(process.env.URL, process.env.SUPABASE_SERVICE_ROLE_KEY);\n',
  'supabase-use-client.neg-server.js': 'import { createClient } from "@supabase/supabase-js";\nexport const db = createClient(process.env.URL, process.env.SUPABASE_SERVICE_ROLE_KEY);\n',
  'supabase-use-client.neg-anon.js': '"use client";\nimport { createClient } from "@supabase/supabase-js";\nexport const db = createClient(process.env.URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);\n',
  'widget.client.js': 'import { createClient } from "@supabase/supabase-js";\nexport const db = createClient(process.env.URL, process.env.SUPABASE_SERVICE_ROLE_KEY);\n',
  'supabase-path.neg-server.js': 'import { createClient } from "@supabase/supabase-js";\nexport const db = createClient(process.env.URL, process.env.SUPABASE_SERVICE_ROLE_KEY);\n',
  'anon.client.js': 'import { createClient } from "@supabase/supabase-js";\nexport const db = createClient(process.env.URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);\n',
  'public-env.pos.js': 'export const key = process.env.NEXT_PUBLIC_API_KEY;\nexport const vite = import.meta.env.VITE_SECRET;\n',
  'public-env.neg-server.js': 'export const key = process.env.API_SECRET;\n',
  'public-env.neg-url.js': 'export const url = process.env.NEXT_PUBLIC_API_URL;\n',
  'public-env.neg-publishable.js': 'export const pk = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;\n',
  'ai-flag.pos.js': 'import OpenAI from "openai";\nexport const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, dangerouslyAllowBrowser: true });\n',
  'ai-flag.neg-false.js': 'import OpenAI from "openai";\nexport const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, dangerouslyAllowBrowser: false });\n',
  'ai-flag.neg-server.js': 'import OpenAI from "openai";\nexport const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });\n',
  'ai-client.pos.js': '"use client";\nimport OpenAI from "openai";\nexport const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });\n',
  'ai-client.neg-server.js': 'import OpenAI from "openai";\nexport const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });\n',
  'ai-client.neg-import.js': '"use client";\nimport { complete } from "./ai-server";\nexport function run() { return complete(); }\n',
  'jwt-none.pos.js': 'import jwt from "jsonwebtoken";\nexport function run(token, secret) {\n  return jwt.verify(token, secret, { algorithms: ["none"] });\n}\n',
  'jwt-none.neg-hs.js': 'import jwt from "jsonwebtoken";\nexport function run(token, secret) {\n  return jwt.verify(token, secret, { algorithms: ["HS256"] });\n}\n',
  'jwt-none.neg-decode.js': 'import jwt from "jsonwebtoken";\nexport function run(token) { return jwt.decode(token); }\n',
  'storage.pos.js': 'localStorage.setItem("token", value);\nsessionStorage.setItem("jwt", value);\n',
  'storage.neg-theme.js': 'localStorage.setItem("theme", value);\n',
  'storage.neg-get.js': 'localStorage.getItem("token");\n',
  'sql-js.pos.js': 'export function run(req, db) { return db.query(`SELECT * FROM users WHERE id = ${req.query.id}`); }\n',
  'sql-js.neg-params.js': 'export function run(req, db) { return db.query("SELECT * FROM users WHERE id = ?", [req.query.id]); }\n',
  'sql-js.neg-literal.js': 'export function run(db) { return db.query("SELECT * FROM users"); }\n',
  'sql-py.pos.py': 'def run(request, cursor):\n    cursor.execute(f"SELECT * FROM users WHERE id = {request.args[\'id\']}")\n',
  'sql-py.neg-params.py': 'def run(request, cursor):\n    cursor.execute("SELECT * FROM users WHERE id = %s", (request.args["id"],))\n',
  'sql-py.neg-literal.py': 'def run(cursor):\n    cursor.execute("SELECT * FROM users")\n',
  'ssrf-js.pos.js': 'export function run(req) { return fetch(req.query.url); }\n',
  'ssrf-js.neg-allow.js': 'export function run(req) { return fetch(ALLOWED[req.query.name]); }\n',
  'ssrf-js.neg-validate.js': 'export function run(req) { return fetch(isSafeUrl(req.query.url)); }\n',
  'ssrf-py.pos.py': 'from flask import request\nimport requests\ndef run():\n    return requests.get(request.args.get("url"))\n',
  'ssrf-py.neg-allow.py': 'from flask import request\nimport requests\ndef run():\n    return requests.get(ALLOWED[request.args.get("name")])\n',
  'ssrf-py.neg-validate.py': 'from flask import request\nimport requests\ndef run():\n    return requests.get(is_safe_url(request.args.get("url")))\n',
  'redirect-js.pos.js': 'export function run(req, res) { return res.redirect(req.query.next); }\n',
  'redirect-js.neg-allow.js': 'export function run(req, res) { return res.redirect(ALLOWED[req.query.next]); }\n',
  'redirect-js.neg-relative.js': 'export function run(req, res) { return res.redirect(isRelativePath(req.query.next)); }\n',
  'redirect-py.pos.py': 'from flask import redirect, request\ndef run():\n    return redirect(request.args.get("next"))\n',
  'redirect-py.neg-allow.py': 'from flask import redirect, request\ndef run():\n    return redirect(ALLOWED[request.args.get("next")])\n',
  'redirect-py.neg-relative.py': 'from flask import redirect, request\ndef run():\n    return redirect(is_relative_path(request.args.get("next")))\n',
  'jwt-decode.pos.js': 'import jwt from "jsonwebtoken";\nexport function run(token) {\n  const decoded = jwt.decode(token);\n  if (decoded.role === "admin") { return true; }\n  return false;\n}\n',
  'jwt-decode.neg-display.js': 'import jwt from "jsonwebtoken";\nexport function run(token, res) {\n  const decoded = jwt.decode(token);\n  res.json({ name: decoded.name, exp: decoded.exp });\n}\n',
  'jwt-decode.neg-verify.js': 'import jwt from "jsonwebtoken";\nexport function run(token, secret) {\n  const decoded = jwt.decode(token);\n  const verified = jwt.verify(token, secret);\n  if (verified.role === "admin") { return true; }\n  return decoded;\n}\n',
  'jwt-decode.pos.py': 'import jwt\ndef run(token):\n    payload = jwt.decode(token, options={"verify_signature": False})\n    if payload["role"] == "admin":\n        return True\n    return False\n',
  'jwt-decode.neg-display.py': 'import jwt\ndef run(token):\n    payload = jwt.decode(token, options={"verify_signature": False})\n    return payload["name"]\n',
  'jwt-decode.neg-verify.py': 'import jwt\ndef run(token, key):\n    payload = jwt.decode(token, key, algorithms=["HS256"])\n    if payload["role"] == "admin":\n        return True\n    return False\n',
};

const CASES = [
  { id: 'orbit.security.supabase-service-role-client', positive: 'supabase-use-client.pos.js', negatives: ['supabase-use-client.neg-server.js', 'supabase-use-client.neg-anon.js'] },
  { id: 'orbit.security.supabase-service-role-likely-browser', positive: 'widget.client.js', negatives: ['supabase-path.neg-server.js', 'anon.client.js'] },
  { id: 'orbit.security.public-env-secret', positive: 'public-env.pos.js', negatives: ['public-env.neg-server.js', 'public-env.neg-url.js', 'public-env.neg-publishable.js'] },
  { id: 'orbit.security.ai-sdk-browser-flag', positive: 'ai-flag.pos.js', negatives: ['ai-flag.neg-false.js', 'ai-flag.neg-server.js'] },
  { id: 'orbit.security.ai-sdk-client-component', positive: 'ai-client.pos.js', negatives: ['ai-client.neg-server.js', 'ai-client.neg-import.js'] },
  { id: 'orbit.security.jwt-none-algorithm', positive: 'jwt-none.pos.js', negatives: ['jwt-none.neg-hs.js', 'jwt-none.neg-decode.js'] },
  { id: 'orbit.security.web-storage-token', positive: 'storage.pos.js', negatives: ['storage.neg-theme.js', 'storage.neg-get.js'] },
  { id: 'orbit.security.js-sql-injection', positive: 'sql-js.pos.js', negatives: ['sql-js.neg-params.js', 'sql-js.neg-literal.js'] },
  { id: 'orbit.security.py-sql-injection', positive: 'sql-py.pos.py', negatives: ['sql-py.neg-params.py', 'sql-py.neg-literal.py'] },
  { id: 'orbit.security.js-ssrf', positive: 'ssrf-js.pos.js', negatives: ['ssrf-js.neg-allow.js', 'ssrf-js.neg-validate.js'] },
  { id: 'orbit.security.py-ssrf', positive: 'ssrf-py.pos.py', negatives: ['ssrf-py.neg-allow.py', 'ssrf-py.neg-validate.py'] },
  { id: 'orbit.security.js-open-redirect', positive: 'redirect-js.pos.js', negatives: ['redirect-js.neg-allow.js', 'redirect-js.neg-relative.js'] },
  { id: 'orbit.security.py-open-redirect', positive: 'redirect-py.pos.py', negatives: ['redirect-py.neg-allow.py', 'redirect-py.neg-relative.py'] },
  { id: 'orbit.security.js-jwt-decode-auth', positive: 'jwt-decode.pos.js', negatives: ['jwt-decode.neg-display.js', 'jwt-decode.neg-verify.js'] },
  { id: 'orbit.security.py-jwt-decode-auth', positive: 'jwt-decode.pos.py', negatives: ['jwt-decode.neg-display.py', 'jwt-decode.neg-verify.py'] },
];

const SEMGREP_BASE_ARGS = [
  '--config', configPath,
  '--json',
  '--quiet',
  '--metrics=off',
  '--disable-version-check',
  '--no-git-ignore',
];

function ruleHits(results, ruleId, file) {
  const suffix = `/${file}`;
  return results.filter((item) => {
    const id = String(item.check_id || '');
    const path = String(item.path || '').replaceAll('\\', '/');
    return id.endsWith(ruleId) && path.endsWith(suffix);
  });
}

const resolvedSemgrep = resolveSecurityTool({
  tool: 'semgrep',
  managedRoot: join(repoRoot, '.orbit', 'tmp', 'security-tools'),
  env: process.env,
  platform: process.platform,
});
if (resolvedSemgrep.status === 'ready') {
  console.log(`Security tests Semgrep source=${resolvedSemgrep.source} version=${resolvedSemgrep.version}`);
}

let results = [];
let fixtureError = null;
if (resolvedSemgrep.status === 'ready') {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'orbit-security-vibe-'));
  try {
    for (const [name, source] of Object.entries(FIXTURES)) {
      const target = join(fixtureRoot, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source);
    }
    const ran = spawnSync(resolvedSemgrep.command, [...resolvedSemgrep.prefix, ...SEMGREP_BASE_ARGS, fixtureRoot], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 180000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, SEMGREP_SEND_METRICS: 'off' },
    });
    if (![0, 1].includes(ran.status)) {
      throw new Error(`Semgrep fixture scan failed (status=${ran.status}): ${ran.error?.message || ran.stderr || ran.stdout}`);
    }
    const parsed = JSON.parse(ran.stdout);
    results = Array.isArray(parsed.results) ? parsed.results : [];
  } catch (error) {
    fixtureError = error;
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}

function requireSemgrepFixtures() {
  if (resolvedSemgrep.status !== 'ready') throw new Error(formatSecurityToolFailure(resolvedSemgrep));
  if (fixtureError) throw fixtureError;
}

function assertRule(spec) {
  requireSemgrepFixtures();
  assert.ok(ruleHits(results, spec.id, spec.positive).length >= 1, `${spec.id} should match ${spec.positive}`);
  for (const file of spec.negatives) {
    assert.equal(ruleHits(results, spec.id, file).length, 0, `${spec.id} should not match ${file}`);
  }
}

test('supabase service-role in use client matches and keeps safe look-alikes clean', () => {
  assertRule(CASES[0]);
});

test('supabase service-role in client-path files is likely exposed and keeps safe look-alikes clean', () => {
  assertRule(CASES[1]);
});

test('public env secret names match and keep safe look-alikes clean', () => {
  assertRule(CASES[2]);
});

test('AI SDK dangerouslyAllowBrowser matches and keeps safe look-alikes clean', () => {
  assertRule(CASES[3]);
});

test('AI SDK client in use client is likely exposed and keeps safe look-alikes clean', () => {
  assertRule(CASES[4]);
});

test('jwt.verify none algorithm matches and keeps safe look-alikes clean', () => {
  assertRule(CASES[5]);
});

test('web storage token keys match and keep safe look-alikes clean', () => {
  assertRule(CASES[6]);
});

test('JS SQL taint matches concatenation and keeps parameterized look-alikes clean', () => {
  assertRule(CASES[7]);
});

test('Python SQL taint matches concatenation and keeps parameterized look-alikes clean', () => {
  assertRule(CASES[8]);
});

test('JS SSRF taint matches request URLs and keeps allowlisted look-alikes clean', () => {
  assertRule(CASES[9]);
});

test('Python SSRF taint matches request URLs and keeps allowlisted look-alikes clean', () => {
  assertRule(CASES[10]);
});

test('JS redirect taint matches request targets and keeps allowlisted look-alikes clean', () => {
  assertRule(CASES[11]);
});

test('Python redirect taint matches request targets and keeps allowlisted look-alikes clean', () => {
  assertRule(CASES[12]);
});

test('JS jwt.decode authorization taint matches and keeps display-only look-alikes clean', () => {
  assertRule(CASES[13]);
});

test('Python jwt.decode authorization taint matches and keeps display-only look-alikes clean', () => {
  assertRule(CASES[14]);
});

test('bundled vibe rules stay local with metrics off and do not claim completeness', async () => {
  const config = await readFile(configPath, 'utf8');
  assert.doesNotMatch(config, /rulesets:/);
  assert.doesNotMatch(config, /semgrep\.dev/);
  assert.ok(SEMGREP_BASE_ARGS.includes('--metrics=off'));
  assert.equal(SEMGREP_BASE_ARGS.includes('auto'), false);
  assert.match(config, /do not find every instance of a class/);
  for (const id of VIBE_RULE_IDS) assert.match(config, new RegExp(`id: ${id.replaceAll('.', '\\.')}`));
  const copy = auditBounds('standard').join(' ');
  assert.match(copy, /do not find every instance/);
  assert.doesNotMatch(copy, /finds all instances/i);
});

test('webhook absence rule is not shipped because helper verification cannot be proved', async () => {
  const config = await readFile(configPath, 'utf8');
  assert.doesNotMatch(config, /id: orbit\.security\.[A-Za-z0-9_.-]*webhook/);
  assert.doesNotMatch(config, /constructEvent/);
});

test('orbit_severity metadata maps bundled vibe findings without printing secret values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-vibe-meta-'));
  try {
    await writeFile(join(root, 'app.js'), '"use client";\ncreateClient(process.env.URL, process.env.SUPABASE_SERVICE_ROLE_KEY);\n');
    const runner = async ({ command, args }) => {
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
      if (command === 'semgrep') {
        assert.ok(args.includes('--metrics=off'));
        assert.equal(args.some((arg) => arg === 'auto'), false);
        const configArg = args[args.indexOf('--config') + 1];
        assert.equal(String(configArg).replaceAll('\\', '/').endsWith('/src/security/rules/semgrep.yml'), true);
        return {
          code: 0,
          stdout: JSON.stringify({
            results: [{
              check_id: 'orbit.security.supabase-service-role-client',
              path: 'app.js',
              start: { line: 2 },
              extra: {
                message: 'A service-role Supabase client in a client component can expose that key to the browser.',
                severity: 'ERROR',
                metadata: { orbit_severity: 'urgent' },
                lines: 'createClient(process.env.URL, process.env.SUPABASE_SERVICE_ROLE_KEY);',
              },
            }],
            paths: { scanned: [join(args.at(-1), 'app.js')] },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
    };
    const result = await scanProject({ project: { path: root }, root, runCommand: runner });
    const finding = result.findings.find((item) => item.ruleId === 'orbit.security.supabase-service-role-client');
    assert.ok(finding);
    assert.equal(finding.severity, 'urgent');
    assert.equal(JSON.stringify(result).includes('sk_live'), false);
    assert.equal(JSON.stringify(result).includes('service_role ey'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
