// #8015 — a checkout with no dependency tree (Claude Code desktop's
// .claude/worktrees/<name>, any plain `git worktree add`) must say so once, with
// the supported remedy. Before this, the pre-push hook marked six gates FAILED and
// advised regenerating baselines although nothing had run, and the test runner
// died with a bare ENOENT on node_modules/electron/path.txt.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { dependencyTreeMissingMessage, inspectDependencyTree } from '../scripts/dependency-tree-preflight.mjs';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE_SCRIPTS = [
  'scripts/run-pre-push-at-refs.mjs',
  'scripts/run-electron-node-script.mjs',
  'scripts/performance-hotpath-gate.mjs',
  'scripts/check-duplicate-top-level-functions.mjs',
];

function cleanGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

function git(cwd, args, env = cleanGitEnv()) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env, windowsHide: true });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

function copyFromSource(root, relative) {
  mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  copyFileSync(path.join(SOURCE, relative), path.join(root, relative));
}

function withTempDir(prefix, body) {
  // Outside any checkout, so Node cannot quietly resolve a parent node_modules.
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function initRepo(root) {
  assert.equal(git(root, ['init', '-b', 'master']).status, 0);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
}

test('pre-push reports one dependencies-missing block and runs no gate', () => {
  withTempDir('orbit-deps-8015-push-', (parent) => {
    const root = path.join(parent, 'repo');
    mkdirSync(root);
    const nodeLog = path.join(parent, 'gate-invocations.log');
    copyFromSource(root, '.githooks/pre-push');
    copyFromSource(root, 'scripts/dependency-tree-preflight.mjs');
    copyFromSource(root, 'src/managed-child-process.js');
    copyFromSource(root, 'src/managed-child-process.cjs');
    copyFromSource(root, 'src/git-execution-contract.cjs');
    copyFromSource(root, 'src/test-process-termination-guard.cjs');
    for (const relative of GATE_SCRIPTS) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.ORBIT_DEPS_GATE_LOG, process.argv[1] + '\\n');\n");
    }
    initRepo(root);
    git(root, ['config', 'core.hooksPath', '.githooks']);
    writeFileSync(path.join(root, 'README.md'), 'fixture\n');
    git(root, ['add', '-A']);
    assert.equal(git(root, ['commit', '--no-verify', '-m', 'fixture']).status, 0);
    const remote = path.join(parent, 'remote.git');
    assert.equal(git(parent, ['init', '--bare', remote]).status, 0);
    git(root, ['remote', 'add', 'origin', remote]);

    const push = git(root, ['push', 'origin', 'HEAD:master'], cleanGitEnv({ ORBIT_DEPS_GATE_LOG: nodeLog }));
    assert.notEqual(push.status, 0, push.output);
    assert.match(push.output, /Push blocked: dependencies missing/);
    assert.match(push.output, /dependency tree is missing in this checkout/);
    assert.match(push.output, /orbit_start_worktree_session/);
    assert.match(push.output, /Do NOT run npm install/);
    assert.doesNotMatch(push.output, /FAILED/);
    assert.doesNotMatch(push.output, /Regenerate the relevant baseline/);
    assert.equal(existsSync(nodeLog), false, `no gate may run: ${existsSync(nodeLog) ? readFileSync(nodeLog, 'utf8') : ''}`);
  });
});

test('the remedy names the canonical checkout and branch for a linked worktree', () => {
  withTempDir('orbit-deps-8015-worktree-', (parent) => {
    const canonical = path.join(parent, 'canonical');
    mkdirSync(path.join(canonical, 'node_modules'), { recursive: true });
    initRepo(canonical);
    writeFileSync(path.join(canonical, '.gitignore'), 'node_modules/\n');
    git(canonical, ['add', '-A']);
    assert.equal(git(canonical, ['commit', '--no-verify', '-m', 'base']).status, 0);
    const worktree = path.join(parent, 'desktop-worktree');
    assert.equal(git(canonical, ['worktree', 'add', '-b', 'claude/fixture-8015', worktree]).status, 0);

    const missing = inspectDependencyTree(worktree);
    assert.deepEqual(missing, [path.join(worktree, 'node_modules')]);
    assert.deepEqual(inspectDependencyTree(canonical), []);

    const message = dependencyTreeMissingMessage({ purpose: 'pre-push', repoRoot: worktree, missing, remote: 'origin' });
    assert.ok(message.includes(`git -C "${path.resolve(canonical)}" push origin claude/fixture-8015`), message);

    const testMessage = dependencyTreeMissingMessage({ purpose: 'test', repoRoot: worktree, missing });
    assert.match(testMessage, /Tests not run: dependencies missing/);
    assert.ok(testMessage.includes(path.resolve(canonical)), testMessage);
  });
});

test('electron is required by the test runner check, not by the pre-push check', () => {
  withTempDir('orbit-deps-8015-electron-', (root) => {
    mkdirSync(path.join(root, 'node_modules'));
    assert.deepEqual(inspectDependencyTree(root), []);
    assert.deepEqual(inspectDependencyTree(root, { electron: true }), [path.join(root, 'node_modules', 'electron', 'path.txt')]);
  });
});

test('the Electron test runner fails fast with the same message instead of ENOENT', () => {
  withTempDir('orbit-deps-8015-runner-', (root) => {
    copyFromSource(root, 'scripts/run-electron-node-test.mjs');
    copyFromSource(root, 'scripts/dependency-tree-preflight.mjs');
    copyFromSource(root, 'src/managed-child-process.js');
    copyFromSource(root, 'src/managed-child-process.cjs');
    copyFromSource(root, 'src/git-execution-contract.cjs');
    copyFromSource(root, 'src/test-process-termination-guard.cjs');
    // Electron's Node 20 does not detect ESM syntax; the repo declares it.
    writeFileSync(path.join(root, 'package.json'), '{ "type": "module" }\n');
    const result = spawnSync(process.execPath, ['scripts/run-electron-node-test.mjs', 'tests/anything.test.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: cleanGitEnv(),
      windowsHide: true,
    });
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Tests not run: dependencies missing/);
    assert.match(result.stderr, /missing: .*node_modules/);
    assert.doesNotMatch(result.stderr, /ENOENT/);
  });
});
