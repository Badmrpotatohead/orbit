import test from 'node:test';
import assert from 'node:assert/strict';
import { runGitIndexPreflight, getGitPreflightRepairGuidance, buildGitPreflightFailureResponse } from '../src/git-preflight.js';

test('runGitIndexPreflight: identifies non-git projects', async () => {
  const result = await runGitIndexPreflight('/mock/root', {
    exists: () => false
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.isGit, false);
  assert.match(result.details[0], /No .git directory found/);
});

test('runGitIndexPreflight: fails if index.lock exists', async () => {
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git') || path.endsWith('index.lock'),
    write: () => {},
    unlink: () => {},
    spawn: async () => ({ stdout: '' }),
    indexLockRetryDelays: []
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.isGit, true);
  assert.strictEqual(result.details.some(d => d.includes('index.lock already exists')), true);
});

test('runGitIndexPreflight: transient index.lock retries and succeeds', async () => {
  let lockChecks = 0;
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => {
      if (path.endsWith('.git')) return true;
      if (path.endsWith('index.lock')) {
        lockChecks++;
        return lockChecks === 1;
      }
      return false;
    },
    write: () => {},
    unlink: () => {},
    spawn: async () => ({ stdout: '' }),
    sleep: async () => {},
    indexLockRetryDelays: [1]
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.diagnostics.indexLockExists, false);
  assert.strictEqual(result.diagnostics.indexLockClearedAfterMs, 1);
});

test('runGitIndexPreflight: fails if write fails', async () => {
  const err = new Error('EACCES');
  err.code = 'EACCES';
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => { throw err; },
    unlink: () => {},
    spawn: async () => ({ stdout: '' })
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.details.some(d => d.includes('Failed to create and remove')), true);
  assert.strictEqual(result.diagnostics.tempWriteError.code, 'EACCES');
});

test('runGitIndexPreflight: passes if temp write succeeds with unrelated Deny ACL output', async () => {
  if (process.platform !== 'win32') return;

  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => {},
    unlink: () => {},
    spawn: async () => ({ stdout: 'folder S-1-5-21-999:(DENY)(W)' }),
    currentSids: ['S-1-5-21-1001']
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.diagnostics.denyAclLines.length, 1);
  assert.strictEqual(result.diagnostics.provenDenyMatches.length, 0);
  assert.strictEqual(result.warnings.some(d => d.includes('not proven')), true);
});

test('runGitIndexPreflight: passes if unresolved Deny SID does not match current identity', async () => {
  if (process.platform !== 'win32') return;

  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => {},
    unlink: () => {},
    spawn: async () => ({ stdout: 'folder S-1-5-21-3226617264-1693607404-3417224708-2167902329:(DENY)(W)' }),
    currentSids: ['S-1-5-21-3241953507-3579115915-3769548838-1001']
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.diagnostics.provenDenyMatches.length, 0);
});

test('runGitIndexPreflight: reports proven Deny ACL matches without overriding successful write test', async () => {
  if (process.platform !== 'win32') return;

  const sid = 'S-1-5-21-1001';
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => {},
    unlink: () => {},
    spawn: async () => ({ stdout: `folder ${sid}:(DENY)(W)` }),
    currentSids: [sid]
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.diagnostics.provenDenyMatches.length, 1);
  assert.strictEqual(result.warnings.some(d => d.includes('matched the current process token')), true);
});

test('runGitIndexPreflight: succeeds if all clear', async () => {
  let written = false;
  let unlinked = false;
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => { written = true; },
    unlink: () => { unlinked = true; },
    spawn: async () => ({ stdout: 'success' })
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(written, true);
  assert.strictEqual(unlinked, true);
});

test('runGitIndexPreflight: temp file cleanup happens after successful write', async () => {
  const calls = [];
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: (path) => { calls.push(['write', path]); },
    unlink: (path) => { calls.push(['unlink', path]); },
    spawn: async () => ({ stdout: '' })
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0][0], 'write');
  assert.strictEqual(calls[1][0], 'unlink');
  assert.strictEqual(calls[0][1], calls[1][1]);
  assert.match(calls[0][1], /orbit-perm-test-/);
});

test('getGitPreflightRepairGuidance: provides correct advice', () => {
  const res1 = { details: ['index.lock already exists at ...'] };
  assert.match(getGitPreflightRepairGuidance(res1), /Remove .git\/index.lock manually/);

  const res2 = { details: ['Failed to write to .git ...'] };
  assert.match(getGitPreflightRepairGuidance(res2), /runner identity/);

  const res3 = { details: [], warnings: ['Deny ACL entries were found on .git but were not proven to apply to the current process token.'] };
  assert.match(getGitPreflightRepairGuidance(res3), /diagnostic only/);

  const res4 = { details: ['Failed to create and remove a temp Git lock file'], diagnostics: { provenDenyMatches: ['x'] } };
  assert.match(getGitPreflightRepairGuidance(res4), /matched the current process token/);
});

test('buildGitPreflightFailureResponse: returns structured dashboard diagnostics', () => {
  const payload = buildGitPreflightFailureResponse('/mock/root', {
    ok: false,
    details: ['.git/index.lock already exists at: /mock/root/.git/index.lock'],
    warnings: ['Deny ACL entries were found on .git but were not proven to apply to the current process token.'],
    diagnostics: {
      process: { username: 'runner' },
      projectRoot: '/mock/root',
      resolvedProjectRoot: '/real/root',
      gitDir: '/mock/root/.git',
      lockPath: '/mock/root/.git/index.lock',
      indexLockExists: true,
      tempWriteError: { code: 'EACCES', message: 'access denied' },
      denyAclLines: ['S-1-5-21-999:(DENY)(W)'],
      provenDenyMatches: []
    }
  });

  assert.strictEqual(payload.ok, false);
  assert.strictEqual(payload.code, 'GIT_INDEX_PREFLIGHT_FAILED');
  assert.match(payload.message, /stale \.git\/index\.lock/);
  assert.strictEqual(payload.gitPreflight.projectPath, '/mock/root');
  assert.strictEqual(payload.gitPreflight.resolvedCwd, '/real/root');
  assert.strictEqual(payload.gitPreflight.gitPathTested, '/mock/root/.git');
  assert.strictEqual(payload.gitPreflight.indexLockExists, true);
  assert.strictEqual(payload.gitPreflight.tempWriteFailed, true);
  assert.strictEqual(payload.gitPreflight.tempWriteError.code, 'EACCES');
  assert.strictEqual(payload.gitPreflight.processUsername, 'runner');
  assert.deepStrictEqual(payload.gitPreflight.windowsDenyAclLines, ['S-1-5-21-999:(DENY)(W)']);
  assert.match(payload.gitPreflight.suggestedRepair, /Remove \.git\/index\.lock manually/);
});

test('runGitIndexPreflight: transient write error (EBUSY) retries once and succeeds', async () => {
  let callCount = 0;
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => {
      callCount++;
      if (callCount === 1) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
    },
    unlink: () => {},
    spawn: async () => ({ stdout: '' })
  });
  assert.strictEqual(result.ok, true, 'should succeed after retry');
  assert.strictEqual(callCount, 2, 'write should be called exactly twice');
  assert.ok(result.diagnostics.tempWriteAttempt1, 'attempt 1 should be logged in diagnostics');
  assert.strictEqual(result.diagnostics.tempWriteAttempt1.code, 'EBUSY');
  assert.strictEqual(result.diagnostics.tempWriteAttempt2, 'ok');
  assert.ok(!result.diagnostics.tempWriteError, 'no tempWriteError on success');
});

test('runGitIndexPreflight: persistent non-transient write error (ENOENT) does not retry', async () => {
  let callCount = 0;
  const err = new Error('ENOENT: no such file or directory');
  err.code = 'ENOENT';
  const result = await runGitIndexPreflight('/mock/root', {
    exists: (path) => path.endsWith('.git'),
    write: () => { callCount++; throw err; },
    unlink: () => {},
    spawn: async () => ({ stdout: '' })
  });
  assert.strictEqual(result.ok, false, 'should fail on persistent non-transient error');
  assert.strictEqual(callCount, 1, 'write should only be called once — no retry for non-transient codes');
  assert.strictEqual(result.diagnostics.tempWriteError.code, 'ENOENT');
  assert.strictEqual(result.diagnostics.tempWriteAttempt1, undefined, 'no retry diagnostics for non-transient error');
});
