import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPtyGitAddGuard, __test__ } from '../src/pty-git-add-guard.js';

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-git-add-guard-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Orbit Test');
  git('config', 'user.email', 'orbit-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  return { dir, git };
}

function writeFiles(dir, prefix, count) {
  for (let i = 0; i < count; i += 1) writeFileSync(join(dir, `${prefix}-${i}.txt`), `${prefix} ${i}\n`);
}

function commit(dir, message) {
  return spawnSync('git', ['commit', '-q', '-m', message], { cwd: dir, encoding: 'utf8' });
}

test('retired count heuristic permits complete isolated work at any file count', async () => {
  const { dir, git } = makeRepo();
  try {
    const result = await installPtyGitAddGuard({ commonGitDir: join(dir, '.git') });
    assert.equal(result.installed, true);
    writeFiles(dir, 'initial', 120);
    git('add', '-A');
    const first = commit(dir, 'initial');
    assert.equal(first.status, 0, first.stdout + first.stderr);

    writeFiles(dir, 'later', 60);
    git('add', '-A');
    const second = commit(dir, 'too many');
    assert.equal(second.status, 0, second.stdout + second.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retirement preserves user hook lines and is idempotent', async () => {
  const { dir, git } = makeRepo();
  try {
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit');
    const userLines = '#!/bin/sh\necho user-hook-ran\n';
    writeFileSync(hookPath, userLines + __test__.legacyPreCommitScriptContent(), { mode: 0o755 });

    const result = await installPtyGitAddGuard({ commonGitDir: join(dir, '.git') });
    assert.equal(result.action, 'retired');
    const content = readFileSync(hookPath, 'utf8');
    assert.ok(content.startsWith(userLines));
    assert.ok(!content.includes(__test__.ROOT_COMMIT_MARKER));
    assert.ok(!content.includes(__test__.legacyPreCommitScriptContent()));

    const again = await installPtyGitAddGuard({ commonGitDir: join(dir, '.git') });
    assert.equal(again.action, 'noop');

    writeFiles(dir, 'initial', 80);
    git('add', '-A');
    const first = commit(dir, 'initial');
    assert.equal(first.status, 0, first.stdout + first.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const managed of [__test__.legacyPreCommitScriptContent(), __test__.preCommitScriptContent()]) {
  test('retiring a known Orbit count block keeps a user hook refusal enabled', async () => {
    const { dir, git } = makeRepo();
    try {
      const hook = join(dir, '.git', 'hooks', 'pre-commit');
      writeFileSync(hook, '#!/bin/sh\necho user-policy-refusal >&2\nexit 7\n' + managed, { mode: 0o755 });
      assert.equal((await installPtyGitAddGuard({ commonGitDir: join(dir, '.git') })).action, 'retired');
      writeFiles(dir, 'work', 71); git('add', '.');
      const result = commit(dir, 'attributed work');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /user-policy-refusal/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
