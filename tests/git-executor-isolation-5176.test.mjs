import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import test from 'node:test';

import {
  execGitInWorker,
  getCachedGitFact,
  gitExecutorDiagnostics,
  refreshGitFacts,
  resetGitExecutorForTests,
  runGitInWorker,
  runGitJob,
  runGitTaskInWorker,
  setGitExecutorLoggerForTests,
} from '../src/git-executor.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';

const execFileAsync = promisify(execFile);
async function nativeGit(cwd, args) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return { status: Number(error.code) || 1, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

function splitNulBytes(output) {
  const paths = [];
  let start = 0;
  for (let end = output.indexOf(0, start); end !== -1; end = output.indexOf(0, start)) {
    if (end > start) paths.push(output.subarray(start, end));
    start = end + 1;
  }
  assert.equal(start, output.length, 'NUL-delimited output must end at a path boundary');
  return paths;
}

function bufferPath(root, name) {
  return Buffer.concat([Buffer.from(root), Buffer.from(sep), name]);
}

function includesExactPath(paths, expected) {
  return paths.some(candidate => candidate.equals(expected));
}

test('buffer encoding preserves NUL-delimited filename bytes through the public API', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows filenames cannot contain tab or newline bytes');
    return;
  }

  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-buffer-paths-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  const names = [
    Buffer.from('space name.txt'),
    Buffer.from('tab\tname.txt'),
    Buffer.from('line\nname.txt'),
    Buffer.from('-leading-dash.txt'),
  ];
  try {
    for (const name of names) await writeFile(bufferPath(cwd, name), 'fixture\n');
  } catch (error) {
    t.skip(`filesystem rejected raw filename bytes (${error?.code || 'unknown'})`);
    return;
  }

  const result = await runGitInWorker(
    cwd,
    ['ls-files', '-z', '--others', '--exclude-standard'],
    { encoding: 'buffer' },
  );
  assert.equal(result.status, 0);
  assert.equal(Buffer.isBuffer(result.stdout), true);
  assert.equal(Buffer.isBuffer(result.stderr), true);
  const actual = splitNulBytes(result.stdout);
  for (const name of names) {
    assert.equal(includesExactPath(actual, name), true, `missing exact path bytes ${name.toString('hex')}`);
  }
});

test('canonical verdict Git evidence and post-publish assertions run inside the Git worker', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-canonical-verdict-evidence-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init', '-b', 'master']);
  await nativeGit(cwd, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(cwd, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(cwd, 'tracked.txt'), 'base\n', 'utf8');
  await nativeGit(cwd, ['add', 'tracked.txt']);
  await nativeGit(cwd, ['commit', '-m', 'base']);
  const baselineCommit = (await nativeGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  await writeFile(join(cwd, 'tracked.txt'), 'delivered\n', 'utf8');
  await nativeGit(cwd, ['commit', '-am', 'delivered']);
  const deliveredCommit = (await nativeGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();

  let eventLoopTicks = 0;
  const heartbeat = setInterval(() => { eventLoopTicks += 1; }, 5);
  const result = await runGitTaskInWorker(cwd, 'canonical-verdict-git-evidence', {
    projectRoot: cwd,
    commitCandidate: deliveredCommit,
    expectsCommit: true,
    assertionInput: {
      projectRoot: cwd,
      canonicalRef: 'refs/heads/master',
      runBranch: null,
      runCommits: [deliveredCommit],
      attributionSource: 'recorded',
      verificationCommit: deliveredCommit,
      integratedCommit: deliveredCommit,
      integrationMethod: 'fast-forward',
      runWrittenPaths: ['tracked.txt'],
      baselineCommit,
      baselineDirtyPaths: [],
    },
  }, { timeout: 120_000, label: 'canonical-verdict-evidence-test' });
  clearInterval(heartbeat);

  assert.equal(result.ok, true);
  assert.equal(result.commitResolutionAtRecord?.state, 'verified');
  assert.equal(result.commitResolutionAtRecord?.resolvedHash, deliveredCommit);
  assert.equal(result.postPublishAssertions?.passed, true);
  assert.ok(eventLoopTicks > 20, `worker assertions must leave the parent event loop responsive (ticks=${eventLoopTicks})`);
});

test('buffer encoding preserves an invalid UTF-8 filename when the platform supports raw path bytes', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows filenames cannot contain arbitrary invalid UTF-8 byte sequences');
    return;
  }

  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-invalid-utf8-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  const invalidName = Buffer.from([0x69, 0x6e, 0x76, 0x61, 0x6c, 0x69, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]);
  try {
    await writeFile(bufferPath(cwd, invalidName), 'fixture\n');
  } catch (error) {
    t.skip(`filesystem rejected raw filename bytes (${error?.code || 'unknown'})`);
    return;
  }

  const result = await runGitInWorker(
    cwd,
    ['ls-files', '-z', '--others', '--exclude-standard'],
    { encoding: 'buffer' },
  );
  assert.equal(result.status, 0);
  assert.equal(Buffer.isBuffer(result.stdout), true);
  assert.equal(includesExactPath(splitNulBytes(result.stdout), invalidName), true);
  assert.equal(result.stdout.includes(Buffer.from([0xef, 0xbf, 0xbd])), false, 'U+FFFD replacement bytes must not appear');
});

test('default and explicit string encodings remain strings', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-encodings-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  const expected = await nativeGit(cwd, ['--version']);
  for (const options of [{}, { encoding: 'utf8' }, { encoding: 'ascii' }]) {
    const result = await runGitInWorker(cwd, ['--version'], options);
    assert.equal(typeof result.stdout, 'string');
    assert.equal(typeof result.stderr, 'string');
    assert.equal(result.stdout, expected.stdout);
    assert.equal(result.stderr, expected.stderr);
  }
});

test('buffer encoding preserves large output near maxBuffer', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-large-buffer-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  const payload = Buffer.alloc(256 * 1024 - 17);
  for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
  await writeFile(join(cwd, 'large.bin'), payload);
  const hash = await runGitInWorker(cwd, ['hash-object', '-w', 'large.bin']);
  assert.equal(hash.status, 0);

  const result = await runGitInWorker(
    cwd,
    ['cat-file', 'blob', hash.stdout.trim()],
    { encoding: 'buffer', maxBuffer: payload.length + 1 },
  );
  assert.equal(result.status, 0);
  assert.equal(Buffer.isBuffer(result.stdout), true);
  assert.equal(result.stdout.length, payload.length);
  assert.equal(result.stdout.equals(payload), true);
});

test('buffer-mode failures do not copy raw streams into logs or thrown diagnostics', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-buffer-failure-'));
  const logs = [];
  setGitExecutorLoggerForTests(line => logs.push(String(line)));
  t.after(async () => {
    setGitExecutorLoggerForTests();
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  const args = ['rev-parse', '--verify'];
  const result = await runGitInWorker(cwd, args, { encoding: 'buffer' });
  assert.notEqual(result.status, 0);
  assert.equal(Buffer.isBuffer(result.stdout), true);
  assert.equal(Buffer.isBuffer(result.stderr), true);
  const rawDiagnostic = result.stderr.toString('utf8').trim();
  assert.ok(rawDiagnostic.length > 0);
  assert.equal(logs.some(line => line.includes(rawDiagnostic)), false);

  await assert.rejects(
    execGitInWorker(cwd, args, { encoding: 'buffer', label: 'buffer-failure-test' }),
    (error) => {
      assert.equal(Object.hasOwn(error, 'stdout'), false);
      assert.equal(Object.hasOwn(error, 'stderr'), false);
      assert.equal(error.message.includes(rawDiagnostic), false);
      return true;
    },
  );
  assert.equal(logs.some(line => line.includes(rawDiagnostic)), false);
});

test('worker git preserves rev-parse and status output without blocking the main loop', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  await nativeGit(cwd, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(cwd, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(cwd, 'tracked.txt'), 'one\n', 'utf8');
  await nativeGit(cwd, ['add', 'tracked.txt']);
  await nativeGit(cwd, ['commit', '-m', 'fixture']);
  await writeFile(join(cwd, 'tracked.txt'), 'one\ntwo\n', 'utf8');

  for (const args of [['rev-parse', 'HEAD'], ['status', '--porcelain']]) {
    const [native, worker] = await Promise.all([nativeGit(cwd, args), runGitInWorker(cwd, args)]);
    assert.equal(worker.status, native.status);
    assert.equal(worker.stdout, native.stdout);
    assert.equal(worker.stderr, native.stderr);
  }

  let ticks = 0;
  const interval = setInterval(() => { ticks += 1; }, 1);
  await Promise.all(Array.from({ length: 40 }, () => runGitInWorker(cwd, ['status', '--porcelain'])));
  clearInterval(interval);
  assert.ok(ticks > 0, 'main event loop should keep advancing while git jobs execute');
  assert.ok(gitExecutorDiagnostics().poolSize >= 2);
  assert.ok(gitExecutorDiagnostics().poolSize <= 4);

  // Control cache age independently of Windows process-launch latency. The
  // two serialized Git reads can legitimately take longer than the 2s TTL.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const facts = await refreshGitFacts(cwd);
  assert.equal(getCachedGitFact(cwd, 'head'), facts.head);
  assert.equal(getCachedGitFact(cwd, 'branch'), facts.branch);
  t.mock.timers.tick(2_001);
  assert.equal(getCachedGitFact(cwd, 'head'), null);
  assert.equal(getCachedGitFact(cwd, 'branch'), null);
  t.mock.timers.reset();
});

test('#6567 git dispatch serializes one repository while unrelated repositories retain pool capacity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-git-executor-load-'));
  const collidingCwds = [];
  const poolSize = gitExecutorDiagnostics().poolSize;
  const legacyWorkerIndex = (cwd) => {
    const key = cwd.toLowerCase();
    let hash = 2166136261;
    for (let i = 0; i < key.length; i += 1) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return Math.abs(hash) % poolSize;
  };
  for (let suffix = 0; collidingCwds.length < 2; suffix += 1) {
    const cwd = join(root, `project-${suffix}`);
    if (collidingCwds.length === 0 || legacyWorkerIndex(cwd) === legacyWorkerIndex(collidingCwds[0])) {
      collidingCwds.push(cwd);
    }
  }
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(root, { recursive: true, force: true });
  });

  const [busyCwd, promptCwd] = collidingCwds;
  await Promise.all([mkdir(busyCwd), mkdir(promptCwd)]);
  const slowArgs = ['-c', 'alias.wait=!powershell -NoProfile -Command Start-Sleep -Milliseconds 750', 'wait'];
  const slowJobs = Array.from({ length: poolSize + 2 }, () => runGitInWorker(busyCwd, slowArgs, {
    timeout: 30_000,
    label: 'git-pool-saturation-fixture',
  }));
  const saturated = gitExecutorDiagnostics();
  assert.equal(saturated.workerLoads.filter(worker => worker.pending > 0).length, 1,
    'the same repository must occupy only one worker');
  assert.ok(saturated.workerLoads.every(worker => worker.pending <= 1),
    'a worker must never run more than one git child at once');
  assert.equal(saturated.queued, poolSize + 1, 'same-repository work must wait in the parent queue');
  assert.equal(saturated.pendingByLabel['git-pool-saturation-fixture'], poolSize + 2,
    'diagnostics must identify the owner of the full backlog');
  assert.equal(saturated.queuedByLabel['git-pool-saturation-fixture'], poolSize + 1,
    'diagnostics must identify the owner of queued work');
  await new Promise(resolveDelay => setTimeout(resolveDelay, 50));

  const prompt = await runGitInWorker(promptCwd, ['--version'], { timeout: 30_000 });
  assert.equal(prompt.status, 0, 'a different repository should retain independent worker capacity');

  const recovery = runGitInWorker(busyCwd, ['--version'], {
    timeout: 30_000,
    label: 'recovery-priority-fixture',
    lane: 'recovery',
  });
  assert.equal((await recovery).status, 0);
  const afterRecovery = gitExecutorDiagnostics();
  assert.ok((afterRecovery.pendingByLabel['git-pool-saturation-fixture'] || 0) > 0,
    'recovery work must run before the repository default-lane backlog drains');
  t.diagnostic(JSON.stringify({
    poolSize,
    sameRepositoryActiveWorkers: saturated.workerLoads.filter(worker => worker.pending > 0).length,
    sameRepositoryQueued: saturated.queued,
    defaultJobsRemainingAfterRecovery: afterRecovery.pendingByLabel['git-pool-saturation-fixture'] || 0,
  }));
  await Promise.all(slowJobs);

  const sharedRepo = join(root, 'shared-repo');
  const linkedWorktree = join(root, 'shared-worktree');
  await mkdir(sharedRepo);
  await nativeGit(sharedRepo, ['init', '-b', 'main']);
  await nativeGit(sharedRepo, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(sharedRepo, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(sharedRepo, 'tracked.txt'), 'shared\n', 'utf8');
  await nativeGit(sharedRepo, ['add', '--', 'tracked.txt']);
  await nativeGit(sharedRepo, ['commit', '-m', 'shared fixture']);
  await nativeGit(sharedRepo, ['worktree', 'add', '-b', 'linked', linkedWorktree]);
  const sharedJobs = [sharedRepo, linkedWorktree].map(cwd => runGitInWorker(cwd, slowArgs, {
    timeout: 30_000,
    label: 'shared-common-dir-fixture',
  }));
  const sharedDiagnostics = gitExecutorDiagnostics();
  assert.equal(sharedDiagnostics.pendingByLabel['shared-common-dir-fixture'], 2);
  assert.equal(sharedDiagnostics.queuedByLabel['shared-common-dir-fixture'], 1,
    'linked worktrees must serialize through their shared Git common directory');
  t.diagnostic(JSON.stringify({ linkedWorktreeJobs: 2, linkedWorktreeQueued: 1 }));
  await Promise.all(sharedJobs);
});

test('identical in-flight git facts share one worker job', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-facts-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  await nativeGit(cwd, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(cwd, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(cwd, 'tracked.txt'), 'one\n', 'utf8');
  await nativeGit(cwd, ['add', 'tracked.txt']);
  await nativeGit(cwd, ['commit', '-m', 'fixture']);

  const before = gitExecutorDiagnostics().spawnCount;
  const results = await Promise.all(Array.from(
    { length: 20 },
    () => runGitInWorker(cwd, ['rev-parse', 'HEAD'], { timeout: 30_000 }),
  ));
  assert.ok(results.every(result => result.status === 0));
  assert.equal(gitExecutorDiagnostics().spawnCount - before, 1);
});

test('Git executor diagnostics expose the rolling subprocess count by call-site label', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-diagnostics-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  const result = await runGitInWorker(cwd, ['--version'], { label: 'diagnostics-fixture' });
  assert.equal(result.status, 0);
  const diagnostics = gitExecutorDiagnostics();
  assert.ok(diagnostics.gitProcessesLastMinute >= 1);
  assert.ok(diagnostics.gitProcessesLastMinuteByLabel['diagnostics-fixture'] >= 1);
  assert.ok(diagnostics.gitProcessesStartedByLabel['diagnostics-fixture'] >= 1);
});

test('identical in-flight repository scans share one worker job and expose coalescing diagnostics', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-read-coalesce-'));
  t.after(async () => {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  await nativeGit(cwd, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(cwd, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(cwd, 'tracked.txt'), 'one\n', 'utf8');
  await nativeGit(cwd, ['add', 'tracked.txt']);
  await nativeGit(cwd, ['commit', '-m', 'fixture']);

  const before = gitExecutorDiagnostics();
  const args = ['log', '-n800', '--format=%H'];
  const results = await Promise.all(Array.from(
    { length: 25 },
    () => runGitInWorker(cwd, args, { timeout: 30_000, label: 'projection-history' }),
  ));
  const after = gitExecutorDiagnostics();
  assert.ok(results.every(result => result.status === 0));
  assert.equal(after.spawnCount - before.spawnCount, 1, 'one overlapping history scan should reach a worker');
  assert.equal(after.coalescedReadCount - before.coalescedReadCount, 24);
  assert.equal(after.inFlightReads, 0, 'the coalescing registry must clear after settlement');

  await writeFile(join(cwd, 'tracked.txt'), 'two\n', 'utf8');
  const orderedBefore = gitExecutorDiagnostics();
  const firstStatus = runGitInWorker(cwd, ['status', '--porcelain=v1'], { timeout: 30_000, label: 'status-before-mutation' });
  const mutation = runGitInWorker(cwd, ['add', 'tracked.txt'], { timeout: 30_000, label: 'intervening-mutation' });
  const secondStatus = runGitInWorker(cwd, ['status', '--porcelain=v1'], { timeout: 30_000, label: 'status-after-mutation' });
  await Promise.all([firstStatus, mutation, secondStatus]);
  const orderedAfter = gitExecutorDiagnostics();
  assert.equal(orderedAfter.spawnCount - orderedBefore.spawnCount, 3, 'a read submitted after a mutation must retain its own worker job');
  assert.equal(orderedAfter.coalescedReadCount, orderedBefore.coalescedReadCount, 'the mutation epoch forbids unsafe cross-mutation coalescing');
});

test('timed-out git includes command context and logs a self-identifying timeout', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-timeout-'));
  const logs = [];
  setGitExecutorLoggerForTests((line) => logs.push(line));
  t.after(async () => {
    setGitExecutorLoggerForTests();
    await resetGitExecutorForTests();
    await new Promise(resolveDelay => setTimeout(resolveDelay, 2_500));
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init']);
  await nativeGit(cwd, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(cwd, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(cwd, 'tracked.txt'), 'one\n', 'utf8');
  await nativeGit(cwd, ['add', 'tracked.txt']);
  await nativeGit(cwd, ['commit', '-m', 'fixture']);

  await assert.rejects(
    execGitInWorker(cwd, ['-c', 'alias.wait=!powershell -NoProfile -Command Start-Sleep -Seconds 2', 'wait'], { timeout: 100, label: 'git-timeout-test' }),
    (caught) => {
      assert.equal(caught.code, 'ETIMEDOUT');
      assert.match(caught.message, new RegExp(`git -c alias\\.wait=!powershell -NoProfile -Command Start-Sleep -Seconds 2 wait in ${cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(caller=git-timeout-test\\)`));
      assert.deepEqual(caught.args, ['-c', 'alias.wait=!powershell -NoProfile -Command Start-Sleep -Seconds 2', 'wait']);
      assert.equal(caught.cwd, cwd);
      assert.equal(caught.label, 'git-timeout-test');
      assert.match(caught.message, /diagnostics=.*queueWaitMs/);
      return true;
    },
  );
  assert.ok(logs.some(line => line.includes(`[git-executor] TIMEOUT git -c alias.wait=!powershell -NoProfile -Command Start-Sleep -Seconds 2 wait cwd=${cwd} caller=git-timeout-test`)));
});

test('Git timeout reaps a long-lived alias child before reusing the repository', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-tree-timeout-'));
  let pid = null;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(async () => {
    if (pid && alive()) { try { process.kill(pid, 'SIGKILL'); } catch { /* fixture already exited */ } }
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await nativeGit(cwd, ['init']);
  await writeFile(join(cwd, 'wait.cjs'), "require('node:fs').writeFileSync('child.pid',String(process.pid));setInterval(()=>{},1000);\n");
  const resultPromise = runGitInWorker(cwd, ['-c', 'alias.wait=!node wait.cjs', 'wait'], {
    timeout: 5000, label: 'git-tree-timeout-7135',
  });
  for (let i = 0; i < 80 && !pid; i++) {
    try { pid = Number(await readFile(join(cwd, 'child.pid'), 'utf8')); } catch { /* wait for fixture startup */ }
    if (!pid) await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'alias child started before timeout');
  const result = await resultPromise;
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.equal(result.error.childClosed, true);
  assert.equal(alive(), false, 'Git alias child must be gone when timeout completes');
  assert.equal((await runGitInWorker(cwd, ['status', '--porcelain'], { label: 'post-timeout-7135' })).status, 0);
});

test('merge-base ancestor predicate returns false without a rejection, while invalid objects remain errors', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-git-executor-predicate-'));
  const logs = [];
  // The executor deliberately unrefs idle workers and watchdogs so it never
  // keeps Orbit alive. Keep this isolated test process referenced while its
  // worker calls are pending.
  const keepAlive = setInterval(() => {}, 100);
  setGitExecutorLoggerForTests((line) => logs.push(String(line)));
  t.after(async () => {
    clearInterval(keepAlive);
    setGitExecutorLoggerForTests();
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  await nativeGit(cwd, ['init', '-b', 'main']);
  await nativeGit(cwd, ['config', 'user.name', 'Orbit Test']);
  await nativeGit(cwd, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(cwd, 'tracked.txt'), 'base\n', 'utf8');
  await nativeGit(cwd, ['add', 'tracked.txt']);
  await nativeGit(cwd, ['commit', '-m', 'base']);
  await nativeGit(cwd, ['checkout', '-b', 'run']);
  await writeFile(join(cwd, 'tracked.txt'), 'run\n', 'utf8');
  await nativeGit(cwd, ['commit', '-am', 'run']);
  const runCommit = (await nativeGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  await nativeGit(cwd, ['checkout', 'main']);
  await writeFile(join(cwd, 'tracked.txt'), 'main\n', 'utf8');
  await nativeGit(cwd, ['commit', '-am', 'main']);

  const predicate = await runGitJob({
    label: 'predicate-test', cwd, args: ['merge-base', '--is-ancestor', runCommit, 'main'], timeout: 30_000,
  });
  assert.equal(predicate.status, 1);
  assert.ok(logs.some(line => line.includes('[git-executor] PREDICATE') && line.includes('result=false status=1')));
  assert.equal(logs.some(line => line.includes('[git-executor] REJECTION') && line.includes('merge-base --is-ancestor')), false);

  const directPredicate = await defaultRunGitAsync(
    cwd,
    ['merge-base', '--is-ancestor', runCommit, 'main'],
    { timeout: 30_000 },
  );
  assert.equal(directPredicate.status, 1, 'launch Git preserves a false predicate as exit-status data');
  assert.equal(directPredicate.ok, false);

  const invalid = await defaultRunGitAsync(cwd, ['merge-base', '--is-ancestor', 'f'.repeat(40), 'main'], { timeout: 30_000 });
  assert.ok(invalid.status >= 128);
  assert.equal(invalid.ok, false);
  assert.ok(invalid.error instanceof Error);
  assert.match(invalid.stderr, /not a valid (object|commit) name|bad object/i);
});
