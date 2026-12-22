import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifySecrets } from '../src/security/secret-classifier.js';
import { scanOutgoingRanges, scanStagedIndex } from '../scripts/git-secret-introductions.mjs';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = () => `ghp_${['A7vQ9mR2', 'x4Kp6Nc8', 'T3zY5dF1', 'h8Jq2Lw6', 'B9sM'].join('')}`;
function run(root, executable, args, options = {}) {
  const result = spawnSync(executable, args, { cwd: root, encoding: 'utf8', windowsHide: process.platform === 'win32', input: options.input, env: { ...process.env, ORBIT_SERVER_URL: 'http://127.0.0.1:1' } });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout || ''}\n${result.stderr || ''}` };
}
function git(root, ...args) { return run(root, 'git', args); }
function put(root, relative, content) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
function fixture({ push = false } = {}) {
  const parent = mkdtempSync(path.join(tmpdir(), 'orbit-git-secrets-'));
  const root = path.join(parent, 'repo');
  mkdirSync(root);
  const files = [
    '.githooks/pre-commit', '.githooks/pre-push',
    'scripts/precommit-secret-gate.mjs', 'scripts/git-secret-introductions.mjs',
    'src/security/secret-classifier.js', 'src/apollo/secret-scan.js', 'src/redact.js',
    'src/managed-child-process.js', 'src/managed-child-process.cjs',
    'src/test-process-termination-guard.cjs',
  ];
  if (push) files.push('scripts/run-pre-push-at-refs.mjs', 'scripts/git-push-source.mjs', 'scripts/dependency-tree-preflight.mjs');
  for (const relative of files) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    copyFileSync(path.join(SOURCE, relative), path.join(root, relative));
  }
  if (push) {
    for (const relative of [
      'scripts/precommit-scope-guard.mjs', 'scripts/run-electron-node-script.mjs',
      'scripts/prompt-number-pre-push-gate.mjs', 'scripts/performance-hotpath-gate.mjs',
      'scripts/check-duplicate-top-level-functions.mjs',
    ]) put(root, relative, 'process.exit(0);\n');
    for (const relative of [
      'tests/ipc-channel-parity-6064.test.mjs', 'tests/route-auth-inventory-6065.test.mjs',
      'tests/declared-vocabulary-writers-6063.test.mjs', 'tests/mcp-write-acting-node-6408.test.mjs',
    ]) put(root, relative, "import test from 'node:test'; test('existing gate stub', () => {});\n");
    mkdirSync(path.join(root, 'node_modules'));
  }
  assert.equal(git(root, 'init', '-b', 'master').status, 0);
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@invalid.local');
  git(root, 'config', 'core.hooksPath', '.githooks');
  put(root, 'README.md', 'clean baseline\n');
  assert.equal(git(root, 'add', '.').status, 0);
  assert.equal(git(root, 'commit', '--no-verify', '-m', 'baseline').status, 0);
  return { root, parent, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}

test('classifier requires credential context and keeps candidate bytes out of results', () => {
  const token = TOKEN();
  const jwt = [Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ sub: 'member-1742', exp: 2099999999 })).toString('base64url'),
    'W7qN9pR3vT5xY2kM8zB4cD6fH1jL0sA9'].join('.');
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from('cryptographic private key material with varied bytes 48aQ2vN9pR7mZ5fT3').toString('base64')}\n`;
  for (const [source, rule] of [
    [token, 'github-pat'], [`Authorization: Bearer ${token}`, 'bearer-token'],
    [jwt, 'jwt'], [pem, 'private-key-header'],
    [`SERVICE_TOKEN=${token}`, 'env-style-secret'], [`password: '${token}'`, 'credential-assignment'],
  ]) {
    const result = classifySecrets({ text: source, relativePath: 'config.yaml' });
    assert.ok(result.findings.some(finding => finding.ruleId === rule), rule);
    assert.ok(!JSON.stringify(result).includes(token));
    assert.ok(!JSON.stringify(result).includes(source));
  }
  for (const source of [
    'sha256:79ab12cd88ef44aa91bc72dd55ee33ff00ab11cd99ef77aa55bb33cc22dd44ee',
    'uuid: 2cc7b5f9-8d2e-4d96-a165-08cbba20fa51',
    'integrity: sha512-QnJvd25Gb3ltZndPcFhkdXJlRGF0YUZpejhJOTBkdXBsT2V0YXRl',
    'const token = process.env.API_TOKEN', 'password: your-token-here',
    'const knownSecretEnrichment = knownSecretsResult;',
    'knownSecretEnrichment: knownSecretsResult?.status',
    'jwt: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJleGFtcGxlIn0.signature00000',
  ]) assert.equal(classifySecrets({ text: source }).findings.length, 0, source);
  const publicFirebase = `const firebaseConfig = { apiKey: 'AIza${'A7vQ9mR2x4Kp6Nc8T3zY5dF1h8Jq2Lw6B9s'.slice(0, 35)}', authDomain: 'web.invalid', projectId: 'web' };`;
  assert.equal(classifySecrets({ text: publicFirebase }).findings.length, 0);
  for (const extension of ['ts', 'json', 'env', 'yaml', 'md', 'py', 'sh', 'go', 'rs']) {
    assert.ok(classifySecrets({ text: `api_key: ${token}`, relativePath: `config.${extension}` }).findings.length > 0, extension);
  }
  assert.equal(classifySecrets({ text: token, knownSecretsResult: { status: 'unavailable' } }).knownSecretEnrichment, 'unavailable');
  assert.equal(classifySecrets({ text: 'custom-value-4Kp9sT2qW7vX', knownSecretsResult: { status: 'ready', entries: [{ value: 'custom-value-4Kp9sT2qW7vX', provider: 'Vault' }] } }).knownSecretEnrichment, 'ran');
});

test('universal QA presents shared classifier findings without source values', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'orbit-qa-secret-'));
  try {
    const token = TOKEN();
    put(root, 'app.js', `const api_key = '${token}';\n`);
    const qa = run(root, 'node', [path.join(SOURCE, 'scripts/qa/universal/qa-secrets-scan.mjs')]);
    assert.notEqual(qa.status, 0);
    assert.ok(qa.output.includes('qa-secrets-scan'));
    assert.ok(!qa.output.includes(token));
    assert.ok(!qa.output.includes(`const api_key = '${token}'`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('real pre-commit hook follows staged blobs in both directions and checks a moved destination', () => {
  const f = fixture();
  try {
    const token = TOKEN();
    put(f.root, 'config.yaml', `service_token: ${token}\n`);
    git(f.root, 'add', 'config.yaml');
    put(f.root, 'config.yaml', 'service_token: clean\n');
    const rejected = git(f.root, 'commit', '-m', 'staged credential');
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.output, /Pre-commit rejected: 1 introduced credential/);
    assert.ok(!rejected.output.includes(token));
    assert.ok(!rejected.output.includes(`service_token: ${token}`));
    git(f.root, 'add', 'config.yaml');
    put(f.root, 'config.yaml', `service_token: ${token}\n`);
    const clean = git(f.root, 'commit', '-m', 'clean index');
    assert.equal(clean.status, 0, clean.output);
    // Historical content outside the changed hunk does not block a clean edit.
    put(f.root, 'README.md', 'clean baseline\nmore text\n');
    git(f.root, 'add', 'README.md');
    assert.equal(git(f.root, 'commit', '-m', 'unrelated').status, 0);
    put(f.root, 'source.env', `SERVICE_TOKEN=${token}\n`);
    git(f.root, 'add', 'source.env');
    assert.equal(git(f.root, 'commit', '--no-verify', '-m', 'historical fixture').status, 0);
    assert.equal(git(f.root, 'mv', 'source.env', 'destination.env').status, 0);
    const moved = git(f.root, 'commit', '-m', 'move');
    assert.notEqual(moved.status, 0);
    assert.match(moved.output, /destination\.env:1/);
    assert.ok(!moved.output.includes(token));
  } finally { f.cleanup(); }
});

test('staged copies, generated-looking configuration, binary blobs, and submodules use Git entry authority', () => {
  const f = fixture();
  try {
    const token = TOKEN();
    put(f.root, 'source.env', `SERVICE_TOKEN=${token}\n`);
    git(f.root, 'add', 'source.env');
    assert.equal(git(f.root, 'commit', '--no-verify', '-m', 'existing source').status, 0);
    copyFileSync(path.join(f.root, 'source.env'), path.join(f.root, 'build-config.yaml'));
    git(f.root, 'add', 'build-config.yaml');
    const copy = scanStagedIndex(f.root);
    assert.ok(copy.findings.some(finding => finding.path === 'build-config.yaml'));
    const known = scanStagedIndex(f.root, { knownSecretsResult: { status: 'ready', entries: [{ value: token, provider: 'Vault', label: 'test' }] } });
    assert.equal(known.knownSecretEnrichment, 'ran');
    assert.ok(known.findings.some(finding => finding.ruleId === 'known-secret'));
    assert.ok(!JSON.stringify(known).includes(token));
    git(f.root, 'reset', '--', 'build-config.yaml');
    put(f.root, 'assets/blob.bin', Buffer.from([0, 1, 2, 3, 4]));
    git(f.root, 'add', 'assets/blob.bin');
    const head = git(f.root, 'rev-parse', 'HEAD').output.trim();
    assert.equal(git(f.root, 'update-index', '--add', '--cacheinfo', `160000,${head},module`).status, 0);
    assert.deepEqual(scanStagedIndex(f.root).findings, []);
  } finally { f.cleanup(); }
});

test('outgoing range adapter scans each supplied ref and reports only introductions', () => {
  const f = fixture();
  try {
    const base = git(f.root, 'rev-parse', 'HEAD').output.trim();
    const first = TOKEN();
    put(f.root, 'one.json', `{"access_token":"${first}"}\n`);
    git(f.root, 'add', 'one.json');
    git(f.root, 'commit', '--no-verify', '-m', 'first introduction');
    const tipOne = git(f.root, 'rev-parse', 'HEAD').output.trim();
    git(f.root, 'checkout', '-b', 'other', base);
    const second = `ghp_${['Z2pR4mN8', 'v7Qk5T1x', 'H3jL9sD6', 'c4F8wY2b', 'A5nV'].join('')}`;
    put(f.root, 'two.rs', `let access_token = "${second}";\n`);
    git(f.root, 'add', 'two.rs');
    git(f.root, 'commit', '--no-verify', '-m', 'second introduction');
    const tipTwo = git(f.root, 'rev-parse', 'HEAD').output.trim();
    const result = scanOutgoingRanges(f.root, [{ tip: tipOne, base }, { tip: tipTwo, base }]);
    assert.deepEqual(new Set(result.findings.map(finding => finding.path)), new Set(['one.json', 'two.rs']));
    assert.equal(result.knownSecretEnrichment, 'unavailable');
    assert.ok(!JSON.stringify(result).includes(first));
    assert.ok(!JSON.stringify(result).includes(second));
    assert.deepEqual(scanOutgoingRanges(f.root, [{ tip: base, base }]).findings, []);
    assert.ok(scanOutgoingRanges(f.root, [{ tip: tipTwo, base: null }]).findings.some(finding => finding.path === 'two.rs'));
    assert.deepEqual(new Set(scanOutgoingRanges(f.root, [{ tip: tipTwo, base: tipOne }]).findings.map(finding => finding.path)), new Set(['two.rs']));
    git(f.root, 'tag', '-a', 'outgoing', '-m', 'tag', tipTwo);
    const tag = git(f.root, 'rev-parse', 'refs/tags/outgoing').output.trim();
    assert.ok(scanOutgoingRanges(f.root, [{ tip: tag, base }]).findings.some(finding => finding.path === 'two.rs'));
  } finally { f.cleanup(); }
});

test('outgoing root commit introductions are inspected', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'orbit-root-secret-'));
  try {
    git(root, 'init', '-b', 'master');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@invalid.local');
    const token = TOKEN();
    put(root, 'config.env', `SERVICE_TOKEN=${token}\n`);
    git(root, 'add', 'config.env');
    assert.equal(git(root, 'commit', '--no-verify', '-m', 'root').status, 0);
    const tip = git(root, 'rev-parse', 'HEAD').output.trim();
    const result = scanOutgoingRanges(root, [{ tip, base: null }]);
    assert.ok(result.findings.some(finding => finding.path === 'config.env'));
    assert.ok(!JSON.stringify(result).includes(token));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('real pre-push hook rejects add-then-remove history after commit-hook bypass', () => {
  const f = fixture({ push: true });
  try {
    const remote = path.join(f.parent, 'remote.git');
    assert.equal(run(f.parent, 'git', ['init', '--bare', remote]).status, 0);
    assert.equal(git(f.root, 'remote', 'add', 'origin', remote).status, 0);
    assert.equal(git(f.root, 'push', '--no-verify', 'origin', 'HEAD:master').status, 0);
    put(f.root, 'README.md', 'clean baseline\nclean follow-up\n');
    git(f.root, 'add', 'README.md');
    assert.equal(git(f.root, 'commit', '-m', 'clean follow-up').status, 0);
    const cleanPush = git(f.root, 'push', '--dry-run', 'origin', 'HEAD:master');
    assert.equal(cleanPush.status, 0, cleanPush.output);
    assert.match(cleanPush.output, /Vault known-secret enrichment: unavailable/);
    assert.equal(git(f.root, 'push', '--no-verify', 'origin', 'HEAD:master').status, 0);
    const token = TOKEN();
    put(f.root, 'config.yaml', `service_token: ${token}\n`);
    git(f.root, 'add', 'config.yaml');
    assert.equal(git(f.root, 'commit', '--no-verify', '-m', 'local credential').status, 0);
    put(f.root, 'config.yaml', 'service_token: clean\n');
    git(f.root, 'add', 'config.yaml');
    assert.equal(git(f.root, 'commit', '--no-verify', '-m', 'later removal').status, 0);
    const push = git(f.root, 'push', '--dry-run', 'origin', 'HEAD:master');
    assert.notEqual(push.status, 0, push.output);
    assert.match(push.output, /Pre-push rejected: 1 introduced credential/);
    assert.match(push.output, /Vault known-secret enrichment: unavailable/);
    assert.match(push.output, /Scope guard \(repo-wide\).*ok/);
    for (const gate of ['IPC channel parity', 'Route-auth inventory snapshot', 'Declared-vocabulary coverage', 'MCP write acting-node coverage', 'Prompt-number ledger gate', 'Performance hot-path gate', 'Duplicate top-level functions']) assert.ok(push.output.includes(gate), gate);
    assert.ok(!push.output.includes(token));
    assert.ok(!push.output.includes(`service_token: ${token}`));
    assert.equal(git(f.root, '--git-dir', remote, 'rev-parse', 'refs/heads/master').output.trim(), git(f.root, 'rev-parse', 'HEAD~2').output.trim());
  } finally { f.cleanup(); }
});
