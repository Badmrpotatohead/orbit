import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { cleanSettledGitIndex } from '../src/settled-index-cleanup.js';

const scratchRoot = resolve('.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout || '');
}

function fixture() {
  const root = mkdtempSync(join(scratchRoot, 'settled-index-'));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-q', '-m', 'base']);
  return root;
}

function indexSnapshot(root) {
  const indexPath = git(root, ['rev-parse', '--git-path', 'index']).trim();
  const indexBytes = readFileSync(resolve(root, indexPath));
  return {
    indexSha256: createHash('sha256').update(indexBytes).digest('hex'),
    indexBytes: indexBytes.toString('base64'),
    entries: git(root, ['ls-files', '--stage', '-z']),
    stagedDiff: git(root, ['diff', '--cached', '--binary', '--full-index']),
    unstagedDiff: git(root, ['diff', '--binary', '--full-index']),
    status: git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  };
}

test('settlement unstages leftover paths while preserving their working-tree bytes', async () => {
  const root = fixture();
  try {
    const residue = 'results/acquisition-782/frozen-verify.json';
    const path = join(root, residue);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"verified":true}\n');
    git(root, ['add', '--', residue]);

    const result = await cleanSettledGitIndex({ projectRoot: root });
    assert.equal(result.ok, true);
    assert.deepEqual(result.paths, [residue]);
    assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
    assert.equal(readFileSync(path, 'utf8'), '{"verified":true}\n');
    assert.match(git(root, ['status', '--porcelain', '--untracked-files=all']), new RegExp(`\\?\\? ${residue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('settlement cleanup never stages, commits, or discards operator modifications', async () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'base.txt'), 'operator work\n');
    const result = await cleanSettledGitIndex({ projectRoot: root });
    assert.equal(result.ok, true);
    assert.equal(readFileSync(join(root, 'base.txt'), 'utf8'), 'operator work\n');
    assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
    assert.equal(git(root, ['status', '--porcelain']), ' M base.txt\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6483 configured workspace settlement preserves the q720 index shape byte-for-byte and uses optional locks', async () => {
  const root = fixture();
  try {
    for (const [path, contents] of [
      ['staged-only.txt', 'base staged\n'],
      ['unstaged-only.txt', 'base unstaged\n'],
      ['overlap.txt', 'base overlap\n'],
      ['mode.sh', '#!/bin/sh\necho base\n'],
      ['.codex/orbit-mcp-managed.json', '{"fingerprint":"base"}\n'],
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
    git(root, ['add', '--', 'staged-only.txt', 'unstaged-only.txt', 'overlap.txt', 'mode.sh', '.codex/orbit-mcp-managed.json']);
    git(root, ['commit', '-q', '-m', 'q720 fixture baseline']);

    writeFileSync(join(root, 'staged-only.txt'), 'operator staged\n');
    git(root, ['add', '--', 'staged-only.txt']);
    writeFileSync(join(root, 'unstaged-only.txt'), 'operator unstaged\n');
    writeFileSync(join(root, 'overlap.txt'), 'operator staged half\n');
    git(root, ['add', '--', 'overlap.txt']);
    writeFileSync(join(root, 'overlap.txt'), 'operator staged half\noperator unstaged half\n');
    writeFileSync(join(root, 'untracked.txt'), 'operator untracked\n');
    chmodSync(join(root, 'mode.sh'), 0o755);
    writeFileSync(join(root, '.codex/orbit-mcp-managed.json'), '{"fingerprint":"operator"}\n');

    const before = indexSnapshot(root);
    const trace = [];
    const runGit = async (cwd, args, options = {}) => {
      trace.push({ cwd, args: [...args], env: {
        GIT_INDEX_FILE: options.env?.GIT_INDEX_FILE ?? null,
        GIT_WORK_TREE: options.env?.GIT_WORK_TREE ?? null,
        GIT_DIR: options.env?.GIT_DIR ?? null,
        GIT_OPTIONAL_LOCKS: options.env?.GIT_OPTIONAL_LOCKS ?? null,
      } });
      return spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
      });
    };
    const result = await cleanSettledGitIndex({
      projectRoot: root,
      projectConfig: {
        gitPublish: { branch: 'main' },
        settings: { worktree: { canonicalBranch: 'main', workspaceBranch: 'orbit/workspace' } },
      },
      runGit,
    });

    assert.deepEqual(result, {
      ok: true,
      skipped: true,
      preserved: true,
      reason: 'configured-workspace-operator-owned',
      workspaceBranch: 'orbit/workspace',
      paths: ['overlap.txt', 'staged-only.txt'],
    });
    assert.deepEqual(indexSnapshot(root), before);
    assert.deepEqual(trace.map(item => item.args), [['diff', '--cached', '--name-only', '-z']]);
    assert.ok(trace.every(item => item.cwd === root && item.env.GIT_OPTIONAL_LOCKS === '0'));
    assert.ok(trace.every(item => item.env.GIT_INDEX_FILE == null && item.env.GIT_WORK_TREE == null && item.env.GIT_DIR == null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
