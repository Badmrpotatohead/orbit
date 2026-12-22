import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import {
  MAX_PERSISTED_ISOLATION_ERROR_CHARS,
  defaultRunGit,
  defaultRunGitAsync,
  ensureRunLifecycleSchema,
  preserveDirtyRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';

function git(cwd, args, options = {}) {
  const result = defaultRunGit(cwd, args, { timeout: 120_000, ...options });
  assert.equal(result.ok, true, result.stderr || result.stdout);
  return result.stdout;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-preserve-6035a-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Fixture']);
  writeFileSync(join(root, '.gitignore'), '.godot/\nnode_modules/\ndist/\nresults/\n', 'utf8');
  writeFileSync(join(root, 'owned.txt'), 'baseline\n', 'utf8');
  writeFileSync(join(root, 'ORBIT.md'), 'canonical rules\n', 'utf8');
  writeFileSync(join(root, 'AGENTS.md'), 'canonical rules\n', 'utf8');
  writeFileSync(join(root, 'CLAUDE.md'), 'canonical rules\n', 'utf8');
  git(root, ['add', '--', '.gitignore', 'owned.txt', 'ORBIT.md', 'AGENTS.md', 'CLAUDE.md']);
  git(root, ['commit', '-m', 'baseline']);
  return { root, baseline: git(root, ['rev-parse', 'HEAD']).trim() };
}

test('defaultRunGit survives output beyond the former 64 MiB ceiling and bounds retained text', () => {
  const { root } = fixture();
  try {
    const payload = 'x'.repeat((65 * 1024 * 1024) + 4096);
    const blob = git(root, ['hash-object', '-w', '--stdin'], { input: payload }).trim();
    const shown = defaultRunGit(root, ['cat-file', 'blob', blob], { timeout: 120_000, trimOutput: false });
    assert.equal(shown.ok, true, shown.stderr || shown.error?.message);
    assert.match(shown.stdout, /Orbit git stdout truncated/);
    assert.ok(shown.stdout.length < 70_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recovery preservation ignores generated/runtime files and survives a very noisy successful stage', async () => {
  const { root, baseline } = fixture();
  try {
    writeFileSync(join(root, 'owned.txt'), 'durable change\n', 'utf8');
    writeFileSync(join(root, 'ORBIT.md'), 'worktree-specific rules\n', 'utf8');
    writeFileSync(join(root, 'AGENTS.md'), 'worktree-specific rules\n', 'utf8');
    writeFileSync(join(root, 'CLAUDE.md'), 'worktree-specific rules\n', 'utf8');
    writeFileSync(join(root, '.orbit-pool-owner.json'), '{}\n', 'utf8');
    mkdirSync(join(root, '.godot'), { recursive: true });
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    mkdirSync(join(root, 'results'), { recursive: true });
    writeFileSync(join(root, '.godot', 'cache.bin'), 'generated\n', 'utf8');
    writeFileSync(join(root, 'node_modules', 'package.bin'), 'generated\n', 'utf8');
    writeFileSync(join(root, 'dist', 'bundle.bin'), 'generated\n', 'utf8');
    writeFileSync(join(root, 'results', 'capture.bin'), 'generated\n', 'utf8');
    const noisyStage = 'warning: line normalization\n'.repeat(2_500_000);
    const runGit = async (cwd, args, options) => {
      const result = await defaultRunGitAsync(cwd, args, options);
      return args.includes('add') && result.ok ? { ...result, stderr: noisyStage } : result;
    };
    const recovery = await preserveDirtyRunWorktree({
      db: { prepare: () => ({ get: () => ({ prompt_number: '6035' }) }) },
      projectRoot: root,
      queueRowId: 6035,
      ownership: {
        runToken: 'prompt-6035-a',
        runBranch: 'run/q6035',
        worktreePath: root,
        baselineCommit: baseline,
        canonicalRef: 'refs/heads/main',
        promptNumber: '6035',
      },
      runGit,
    });
    assert.equal(recovery.ok, true, JSON.stringify(recovery));
    assert.equal(recovery.preserved, true);
    assert.deepEqual(recovery.changedPaths, ['owned.txt']);
    assert.ok(recovery.manifest.patchBytes > 0);
    assert.equal(git(root, ['show', '-s', '--format=%ae', recovery.manifest.recoveryCommit]), 'orbit@sivants.local');
    assert.equal(git(root, ['show', '-s', '--format=%an', recovery.manifest.recoveryCommit]), 'Orbit Recovery');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle cleanup errors are persisted with a deterministic bound and marker', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY)');
    ensureRunLifecycleSchema(db);
    db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, created_at, updated_at)
      VALUES (6035, 'orbit', 'running', '{}', 'x', 'x')`).run();
    transitionRunLifecycle(db, 6035, 'cleanup-pending', {
      cleanupError: 'warning'.repeat(2_000_000),
      force: true,
    });
    const stored = db.prepare('SELECT cleanup_error FROM worktree_run_lifecycle WHERE queue_row_id = 6035').get().cleanup_error;
    assert.ok(stored.length <= MAX_PERSISTED_ISOLATION_ERROR_CHARS);
    assert.match(stored, /Orbit database error truncated/);
  } finally {
    db.close();
  }
});
