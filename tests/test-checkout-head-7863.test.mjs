import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return String(result.stdout || '').trim();
}

test('the Electron test runner fails when a test commits into its checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-test-head-7863-'));
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'tests', 'helpers'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    cpSync(join(repoRoot, 'scripts', 'run-electron-node-test.mjs'), join(root, 'scripts', 'run-electron-node-test.mjs'));
    cpSync(join(repoRoot, 'scripts', 'dependency-tree-preflight.mjs'), join(root, 'scripts', 'dependency-tree-preflight.mjs'));
    for (const file of ['managed-child-process.js', 'managed-child-process.cjs', 'test-process-termination-guard.cjs', 'git-execution-contract.cjs']) {
      cpSync(join(repoRoot, 'src', file), join(root, 'src', file));
    }
    cpSync(join(repoRoot, 'scripts', 'test-result-ledger-reporter.mjs'), join(root, 'scripts', 'test-result-ledger-reporter.mjs'));
    cpSync(join(repoRoot, 'tests', 'helpers', 'production-queue-guard.mjs'), join(root, 'tests', 'helpers', 'production-queue-guard.mjs'));
    writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
    // The tree Node resolves, not <repoRoot>/node_modules: a Claude Code desktop
    // worktree has none of its own and resolves the canonical tree above it (#8015).
    const nodeModules = dirname(dirname(createRequire(import.meta.url).resolve('electron/package.json')));
    symlinkSync(nodeModules, join(root, 'node_modules'), 'junction');
    writeFileSync(join(root, 'test', 'commits.test.mjs'), `
      import test from 'node:test';
      import { writeFileSync } from 'node:fs';
      import { spawnSync } from 'node:child_process';
      test('commits in the runner checkout', () => {
        writeFileSync('created-by-test.txt', 'unsafe\\n');
        const result = spawnSync('git', ['add', 'created-by-test.txt'], { encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.stderr);
        const commit = spawnSync('git', ['commit', '-m', 'unsafe test commit'], { encoding: 'utf8' });
        if (commit.status !== 0) throw new Error(commit.stderr);
      });
    `);
    git(root, ['init', '-b', 'master']);
    git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
    git(root, ['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(root, 'README.md'), 'fixture\n');
    git(root, ['add', 'README.md']);
    git(root, ['commit', '-m', 'fixture base']);
    const before = git(root, ['rev-parse', 'HEAD']);
    const runnerEnv = { ...process.env };
    for (const key of Object.keys(runnerEnv)) {
      if (/^GIT_CONFIG(_|$)/.test(key)) delete runnerEnv[key];
    }
    const result = spawnSync(process.execPath, ['scripts/run-electron-node-test.mjs', 'test/commits.test.mjs'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      env: runnerEnv,
    });
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /TEST CHECKOUT HEAD CHANGED/);
    assert.notEqual(git(root, ['rev-parse', 'HEAD']), before);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
