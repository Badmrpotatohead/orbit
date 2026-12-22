import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { createNodeSyncStatusTracker } from '../src/node-sync-status.js';
import { execGitInWorker, runGitInWorker, gitExecutorDiagnostics, resetGitExecutorForTests } from '../src/git-executor.js';

test('unchanged canonical polling uses one command and follows external commits and ref deletion', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-poll-7146-'));
  const native = promisify(execFile);
  const git = args => native('git', args, { cwd, windowsHide: true });
  try {
    await git(['init']);
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
    await git(['update-ref', 'refs/heads/published', 'HEAD']);
    let calls = 0;
    const tracker = createNodeSyncStatusTracker({ cwd, canonicalBranch: 'published', runGit: (args, root) => {
      calls++;
      return execGitInWorker(root, args, { label: 'polling-test-7146' });
    } });
    const first = await tracker.refresh();
    assert.equal(first.state, 'current');
    assert.equal(calls, 3);
    for (let i = 0; i < 20; i++) assert.equal((await tracker.refresh()).state, 'current');
    assert.equal(calls, 23, '20 unchanged polls use 20 commands instead of 80');
    t.diagnostic('20 steady-state polls: 20 Git processes, previously 80 (75% fewer)');
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'external change']);
    const moved = await tracker.refresh();
    assert.equal(moved.state, 'pulled_not_restarted');
    assert.notEqual(moved.currentHead, first.currentHead);
    await git(['update-ref', '-d', 'refs/heads/published']);
    assert.equal((await tracker.refresh()).state, 'unknown');
    await git(['update-ref', 'refs/heads/published', 'HEAD']);
    assert.equal((await tracker.refresh()).originHead, moved.currentHead);
  } finally {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('failed derived facts are retried even when refs do not move', async () => {
  const head = 'a'.repeat(40), origin = 'b'.repeat(40);
  let fail = true, counts = 0;
  const tracker = createNodeSyncStatusTracker({ canonicalBranch: 'master', runGit: async args => {
    if (args[0] === 'rev-parse') return { stdout: `${head}\n${origin}\n` };
    if (args[0] === 'show') return { stdout: '2026-09-04T00:00:00Z' };
    counts++;
    if (fail) throw new Error('transient read failure');
    assert.equal(args[2], `${head}..${origin}`, 'derived facts use the sampled immutable IDs');
    return { stdout: '2' };
  } });
  assert.equal((await tracker.refresh()).state, 'unknown');
  fail = false;
  assert.equal((await tracker.refresh()).behind, 2);
  assert.equal(counts, 2);
});

test('unchanged refs still revalidate derived history after five minutes', async () => {
  let clock = 0, behind = 1, counts = 0;
  const head = 'a'.repeat(40), origin = 'b'.repeat(40);
  const tracker = createNodeSyncStatusTracker({ canonicalBranch: 'master', now: () => clock, runGit: async args => {
    if (args[0] === 'rev-parse') return { stdout: `${head}\n${origin}\n` };
    if (args[0] === 'show') return { stdout: '2026-09-04T00:00:00Z' };
    counts++; return { stdout: String(behind) };
  } });
  assert.equal((await tracker.refresh()).behind, 1);
  behind = 2; clock = 15_000;
  assert.equal((await tracker.refresh()).behind, 1);
  clock = 300_001;
  assert.equal((await tracker.refresh()).behind, 2);
  assert.equal(counts, 2);
});

test('unlabeled public Git calls report the relative source location and preserve explicit labels', async () => {
  const caller = new Function('git', 'cwd', 'options', 'return git(cwd, ["--version"], options);\n//# sourceURL=file:///fixture/src/poller-7146.js');
  try {
    assert.equal((await caller(runGitInWorker, process.cwd(), {})).status, 0);
    await caller(execGitInWorker, process.cwd(), {});
    await caller(runGitInWorker, process.cwd(), { label: 'explicit-7146' });
    const counts = gitExecutorDiagnostics().gitProcessesLastMinuteByLabel;
    const label = Object.keys(counts).find(key => key.startsWith('source:src/poller-7146.js:'));
    assert.ok(label, JSON.stringify(counts));
    assert.equal(counts[label], 2);
    assert.equal(counts['explicit-7146'], 1);
  } finally { await resetGitExecutorForTests(); }
});
