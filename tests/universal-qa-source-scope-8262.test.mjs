import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';
import { collectSourceFiles, isHistoricalSourcePath, readSources } from '../scripts/qa/universal/qa-utils.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECKS = ['qa-dangling-handlers', 'qa-duplicate-functions', 'qa-duplicate-ids', 'qa-debug-leftovers'];

function put(root, rel, source) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}

function fixture(t, isolated = false) {
  const scratch = join(REPO, '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const parent = mkdtempSync(join(scratch, 'qa-source-scope-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = isolated ? join(parent, 'BLC', '.worktrees', 'dependency-pool', 'slot-4') : join(parent, 'BLC');
  put(root, 'index.html', '<div id="current"></div><button onclick="ready()">Go</button>\n<script>document.getElementById("current");</script>\n');
  put(root, 'src/app.js', 'function ready() {}\n');
  for (const [index, rel] of [
    'scripts/probe.mjs', 'tests/spec.js', '.hidden/current.js', 'untracked.js',
    '.orbit/custom/current.js', '.worktrees-other/current.js',
    '.orbit/artifacts-other/current.js', 'src/artifacts/current.js',
  ].entries()) put(root, rel, `const marker${index} = 1;\n`);
  return root;
}

function history(root) {
  const js = 'function savedAudit() {}\nfunction savedAudit() {}\ndebugger;\ndocument.getElementById("recordingModal");\n';
  const html = '<div id="old"></div><div id="old"></div><button onclick="missingHistoricalHandler()">Old</button>\n<script>document.getElementById("recordingModalContent");</script>\n';
  put(root, '.worktrees/sessions/old/src/app.js', js);
  put(root, '.worktrees/dependency-pool/slot-1/index.html', html);
  put(root, '.orbit/artifacts/tests/audit.mjs', js);
  put(root, '.orbit/artifacts/tests/old.html', html);
}

function scan(root, check) {
  const child = spawnSync(process.execPath, [join(REPO, 'scripts', 'qa', 'universal', `${check}.mjs`)], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(child.status, result.pass ? 0 : 1, child.stderr);
  // Wall duration is not part of finding identity.
  delete result.notes.duration_ms;
  return result;
}

test('historical path boundaries accept Windows separators without blanket exclusions', () => {
  for (const rel of [
    '.worktrees\\sessions\\old\\app.js', 'nested\\.worktrees\\slot-1\\app.js',
    '.orbit\\artifacts\\tests\\audit.mjs', 'nested/.orbit/artifacts/audit.mjs',
    '.WORKTREES/old/app.js', '.ORBIT/ARTIFACTS/test.js',
  ]) assert.equal(isHistoricalSourcePath(rel), true, rel);
  for (const rel of [
    '.hidden/app.js', 'scripts/audit.mjs', 'tests/current.js', 'untracked.js',
    '.worktrees-other/app.js', '.orbit/artifacts-other/app.js', '.orbit/custom/app.js',
    'src/artifacts/app.js', 'src/worktrees/app.js', 'src/.orbit.js',
  ]) assert.equal(isHistoricalSourcePath(rel), false, rel);
});

for (const isolated of [false, true]) {
  test(`BLC-shaped ${isolated ? 'isolated-worktree' : 'checkout'} keeps runtime findings invariant under historical copies`, t => {
    const root = fixture(t, isolated);
    const current = readSources(root, { runtimeOnly: true });
    assert.equal(collectSourceFiles(root).length, 10);
    assert.equal(current.length, 11);
    const before = CHECKS.map(check => scan(root, check));
    assert.ok(before.every(result => result.pass));
    history(root);
    assert.equal(collectSourceFiles(root).length, 14);
    assert.equal(readSources(root).length, 17);
    assert.equal(collectSourceFiles(root, { runtimeOnly: true }).length, 10);
    assert.deepEqual(readSources(root, { runtimeOnly: true }), current);
    assert.deepEqual(CHECKS.map(check => scan(root, check)), before);
    console.log(`BLC fixture (${isolated ? 'isolated' : 'normal'}): broad files 10 -> 14, records 11 -> 17; runtime files 10 -> 10, records 11 -> 11; historical-only finding provenance: .worktrees/{sessions,dependency-pool}, .orbit/artifacts/tests; runtime findings 0 -> 0`);
  });
}

test('current duplicates, missing handlers and IDs, and debug defects still fail with current provenance', t => {
  const root = fixture(t, true);
  history(root);
  put(root, 'index.html', '<div id="current"></div><div id="current"></div><button onclick="missingCurrentHandler()">Go</button>\n<script>document.getElementById("missingCurrentId");</script>\n');
  put(root, 'src/app.js', 'function ready() {}\nfunction ready() {}\ndebugger;\n');
  // Historical definitions must not mask a genuine current-checkout defect.
  put(root, '.orbit/artifacts/tests/definitions.js', 'function missingCurrentHandler() {}\nconst markup = \'<div id="missingCurrentId"></div>\';\n');
  const [dangling, functions, ids, debug] = CHECKS.map(check => scan(root, check));
  assert.deepEqual(dangling.failed, [
    { type: 'handler', name: 'missingCurrentHandler', files: ['index.html'] },
    { type: 'id', id: 'missingCurrentId', files: ['index.html#inline-script-1'] },
  ]);
  assert.deepEqual(functions.failed, [{ file: 'src/app.js', name: 'ready', count: 2, lines: [1, 2] }]);
  assert.deepEqual(ids.failed, [{ file: 'index.html', id: 'current', count: 2 }]);
  assert.deepEqual(debug.failed, [{ file: 'src/app.js', line: 3, type: 'debugger' }]);
  assert.ok([dangling, functions, ids, debug].every(result => !result.pass));
  console.log('Seeded current defects: missingCurrentHandler@index.html; missingCurrentId@index.html#inline-script-1; duplicate ready@src/app.js:1,2; duplicate current@index.html; debugger@src/app.js:3; all four checks exit 1');
});

test('security scan retains historical, hidden, script, test, and untracked coverage plus Firebase exemption', t => {
  const root = fixture(t);
  const firebase = readFileSync(join(REPO, 'test', 'fixtures', 'firebase-config.js'), 'utf8');
  put(root, 'firebase-config.js', firebase);
  assert.equal(scan(root, 'qa-secrets-scan').pass, true);
  // Build a synthetic positive without storing a credential-shaped literal.
  const token = `ghp_${['A7vQ9mR2', 'x4Kp6Nc8', 'T3zY5dF1', 'h8Jq2Lw6', 'B9sM'].join('')}`;
  const paths = [
    '.worktrees/sessions/old/secret.js', '.orbit/artifacts/tests/secret.mjs',
    '.hidden/current.js', 'scripts/probe.mjs', 'tests/spec.js', 'untracked.js',
  ];
  for (const rel of paths) put(root, rel, `const api_key = '${token}';\n`);
  const result = scan(root, 'qa-secrets-scan');
  assert.equal(result.pass, false);
  assert.deepEqual([...new Set(result.failed.map(item => item.file))].sort(), paths.sort());
  assert.ok(result.failed.every(item => item.line === 1));
  assert.ok(!JSON.stringify(result).includes(token));
  assert.equal(readSources(root).length, 14);
  console.log('Security: six seeded source paths detected including nested worktree/artifact copies; public Firebase fixture passes; candidate bytes absent from output');
});
