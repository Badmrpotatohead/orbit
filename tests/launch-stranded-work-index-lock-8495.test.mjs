import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { captureLaunchStrandedWork } from '../src/launch-stranded-work.js';
import { resolveIsolationClaimContext, resetProjectLaunchHousekeepingCache } from '../src/spawn/spawn-claude-code.js';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function fixture(t) {
  const scratch = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'launch-index-lock-8495-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(root, 'tracked.txt'), 'base\n');
  git(root, ['add', '--', 'tracked.txt']);
  git(root, ['commit', '-m', 'seed']);
  return { root, lockPath: join(root, '.git', 'index.lock') };
}

const emptyDb = { prepare: () => ({ all: () => [] }) };
const noGitProcesses = async () => ({ complete: true, processes: [] });

test('a stale unowned index lock is removed, refreshed once, and launch capture proceeds', async t => {
  const { root, lockPath } = fixture(t);
  writeFileSync(lockPath, '');
  const oldSeconds = (Date.now() - 60 * 60_000) / 1000;
  utimesSync(lockPath, oldSeconds, oldSeconds);
  const calls = [];
  let processInspections = 0;
  const runGit = async (cwd, args) => {
    calls.push(args);
    try { return { status: 0, stdout: git(cwd, args), stderr: '' }; }
    catch (error) { return { status: Number(error.status) || 1, stdout: error.stdout || '', stderr: error.stderr || '', error }; }
  };

  const result = await captureLaunchStrandedWork({
    projectRoot: root,
    slug: 'fixture',
    db: emptyDb,
    runGit,
    inspectProcesses: async () => { processInspections += 1; return noGitProcesses(); },
  });

  assert.equal(statSync(join(root, '.git')).isDirectory(), true);
  assert.equal(processInspections, 2, 'process ownership must be rechecked immediately before unlink');
  assert.equal(calls.filter(args => args[0] === 'update-index' && args[1] === '--refresh').length, 1);
  assert.equal(calls.some(args => args[0] === 'status'), true);
  assert.match(result.logs.join('\n'), new RegExp(`removed stale Git index lock .*index\\.lock`, 'i'));
  assert.throws(() => statSync(lockPath), { code: 'ENOENT' });
});

test('a stale lock associated with a live repository git process is left in place with a clear message', async t => {
  const { root, lockPath } = fixture(t);
  writeFileSync(lockPath, '');
  const oldSeconds = (Date.now() - 60 * 60_000) / 1000;
  utimesSync(lockPath, oldSeconds, oldSeconds);

  await assert.rejects(
    captureLaunchStrandedWork({
      projectRoot: root,
      slug: 'fixture',
      db: emptyDb,
      inspectProcesses: async () => ({ complete: true, processes: [{ pid: 4242, name: 'git.exe' }] }),
    }),
    error => {
      assert.equal(error.code, 'GIT_INDEX_LOCK_BLOCKED');
      assert.match(error.message, /index\.lock.*age 1h.*live repository Git process.*git\.exe PID 4242/i);
      return true;
    },
  );
  assert.equal(statSync(lockPath).isFile(), true);
});

test('when no index lock exists, process inspection is skipped and stranded-work behavior is unchanged', async t => {
  const { root } = fixture(t);
  let inspected = false;
  const result = await captureLaunchStrandedWork({
    projectRoot: root,
    slug: 'fixture',
    db: emptyDb,
    inspectProcesses: async () => { inspected = true; throw new Error('must not inspect'); },
  });
  assert.equal(inspected, false);
  assert.deepEqual(result.logs, []);
});

test('a stranded-work git timeout is row-attributable and retains a retryable row deferral', async () => {
  resetProjectLaunchHousekeepingCache();
  let timeout;
  try {
    await captureLaunchStrandedWork({
      projectRoot: 'C:/repo',
      slug: 'orbit',
      db: emptyDb,
      runGit: async () => ({ status: null, stdout: '', error: { code: 'ETIMEDOUT' } }),
    });
  } catch (error) {
    timeout = error;
  }
  assert.equal(timeout?.code, 'ISOLATION_PHASE_TIMEOUT');
  assert.equal(timeout?.retryable, true);
  const result = await resolveIsolationClaimContext({
    candidateRow: { id: 8495, project: 'orbit' },
    captureStrandedWorkBeforeClaim: async () => { throw timeout; },
    completeHeldCommitsBeforeClaim: async () => ({ safeToClaim: true }),
    db: {},
    log: () => {},
    prepareRunClaimContext: async () => ({ enabled: true }),
    projectConfig: {},
    projectRoot: 'C:/repo',
    reconcileProjectScaffold: ({ projectConfig }) => projectConfig,
    runIndexJanitor: async () => ({ ran: false }),
    slug: 'orbit',
  });

  assert.equal(result.shouldContinue, true);
  assert.equal(result.scope, 'row-attributable');
  assert.equal(result.rowDeferral.queueRowId, 8495);
  assert.equal(result.rowDeferral.gate, 'stranded-work');
  assert.equal(result.rowDeferral.code, 'ISOLATION_PHASE_TIMEOUT');
  assert.equal(result.rowDeferral.evidence.retryable, true);
});
