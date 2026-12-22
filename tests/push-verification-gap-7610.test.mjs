// Prompt #7610, task 4 — an agent push made with `--no-verify` is flagged on the
// row as a verification gap.
//
// The fixture uses a real bare origin and a real push, because the detection is
// "the pre-push hook's own record is missing for that push": only a real push
// proves whether the hook ran. The run's commits are made with `--no-verify`
// deliberately so this test needs no queue database — the pre-push recorder is
// database-free by design, and the pre-push path is the only one under test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runGitInWorker } from '../src/git-executor.js';

function cleanGitEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)));
}
const fixtureRunGit = (cwd, args, options) => runGitInWorker(cwd, args, { ...options, env: cleanGitEnv(options.env) });

import { getRecordedRunPushes, provisionRunCommitRecorder } from '../src/run-commit-record.js';
import {
  PUSH_VERIFICATION_GAP_REASON,
  classifyPushVerificationGap,
  pushVerificationGapPatch,
} from '../src/push-verification-gap.js';

const RUN_TOKEN = 'run-token-7610';

function git(cwd, args, env = cleanGitEnv()) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitResult(cwd, args, env = cleanGitEnv()) {
  try {
    return { status: 0, stdout: String(git(cwd, args, env) || '') };
  } catch (error) {
    return { status: error?.status ?? 1, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || '') };
  }
}

function write(path, value) {
  writeFileSync(path, value, 'utf8');
}

function fixture() {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'orbit-7610-push-'));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const records = join(root, 'records');
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(root, ['init', '--bare', '-b', 'main', origin]);
  git(root, ['init', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['remote', 'add', 'origin', origin]);

  // The repository's own pre-push hook, which the run-scoped one must chain to
  // and must NOT let a --no-verify push skip.
  const originalHooks = join(repo, '.fixture-hooks');
  mkdirSync(originalHooks, { recursive: true });
  const hookLog = join(root, 'original-hook.log');
  const originalHook = join(originalHooks, 'pre-push');
  write(originalHook, `#!/bin/sh\nprintf 'ran\\n' >> ${JSON.stringify(hookLog)}\nexit 0\n`);
  if (process.platform !== 'win32') execFileSync('chmod', ['+x', originalHook]);
  git(repo, ['config', 'core.hooksPath', '.fixture-hooks']);

  write(join(repo, 'seed.txt'), 'seed\n');
  git(repo, ['add', 'seed.txt']);
  git(repo, ['commit', '--no-verify', '-m', 'fixture baseline']);
  git(repo, ['push', '--no-verify', '-u', 'origin', 'main']);
  const baseline = String(git(repo, ['rev-parse', 'HEAD']) || '').trim();
  return { root, origin, repo, records, baseline, originalHook, hookLog };
}

test('a push that ran the run-scoped pre-push hook is recorded, and --no-verify is not', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
    queueRowId: 7610,
    project: 'fixture',
    worktreePath: f.repo,
    baselineCommit: f.baseline,
    runToken: RUN_TOKEN,
    launchAttemptId: 'attempt-7610',
    runBranch: 'main',
    queueDbPath: join(f.root, 'queue.db'),
    recordsRoot: f.records,
  });
  const runEnv = { ...cleanGitEnv(), ...recorder.env };
  assert.ok(existsSync(join(recorder.hooksDir, 'pre-push')), 'the run-scoped pre-push hook is written');

  // 1. An ordinary push runs the hook, chains to the repository's own hook, and records the push.
  write(join(f.repo, 'one.txt'), 'one\n');
  git(f.repo, ['add', 'one.txt']);
  git(f.repo, ['commit', '--no-verify', '-m', '[Fixture] Prompt #7610 — verified push']);
  const verified = String(git(f.repo, ['rev-parse', 'HEAD']) || '').trim();
  git(f.repo, ['push', 'origin', 'main'], runEnv);

  let pushes = getRecordedRunPushes(7610, { recordsRoot: f.records, runToken: RUN_TOKEN });
  assert.equal(pushes.length, 1, 'the verified push left exactly one pre-push record');
  assert.deepEqual(pushes[0].pushedCommits, [verified]);
  assert.ok(pushes[0].refs.some(ref => ref.localSha === verified), 'the ref update names the pushed tip');
  assert.equal(readFileSync(f.hookLog, 'utf8').trim().split(/\r?\n/).length, 1, 'the repositorys own pre-push hook still ran');

  // 2. A push made with --no-verify never reaches the hook, so nothing is recorded.
  write(join(f.repo, 'two.txt'), 'two\n');
  git(f.repo, ['add', 'two.txt']);
  git(f.repo, ['commit', '--no-verify', '-m', '[Fixture] Prompt #7610 — unverified push']);
  const unverified = String(git(f.repo, ['rev-parse', 'HEAD']) || '').trim();
  assert.notEqual(unverified, verified);
  const bypassed = gitResult(f.repo, ['push', '--no-verify', 'origin', 'main'], runEnv);
  assert.equal(bypassed.status, 0);
  // The commit really did reach the remote — this is publication, not a claim.
  const remoteTip = String(git(f.root, ['--git-dir', f.origin, 'rev-parse', 'main']) || '').trim();
  assert.equal(remoteTip, unverified);

  pushes = getRecordedRunPushes(7610, { recordsRoot: f.records, runToken: RUN_TOKEN });
  assert.equal(pushes.length, 1, 'the --no-verify push added no record');
  assert.equal(readFileSync(f.hookLog, 'utf8').trim().split(/\r?\n/).length, 1, 'the repositorys own pre-push hook was skipped by --no-verify');

  // 3. That difference is the row flag.
  const gap = classifyPushVerificationGap({
    runToken: RUN_TOKEN,
    recordedPushes: pushes,
    publishedCommits: [{ hash: unverified, source: 'recorded-run-commit' }],
  });
  assert.equal(gap.detected, true);
  assert.equal(gap.reason, PUSH_VERIFICATION_GAP_REASON.PRE_PUSH_RECORD_MISSING);
  assert.deepEqual(gap.commits.map(commit => commit.hash), [unverified]);

  const patch = pushVerificationGapPatch(gap, { now: Date.parse('2026-09-17T12:00:00Z') });
  assert.equal(patch.reason, PUSH_VERIFICATION_GAP_REASON.PRE_PUSH_RECORD_MISSING);
  assert.deepEqual(patch.commits, [unverified]);
  assert.match(patch.headline, /--no-verify/);
  assert.equal(patch.detectedAt, '2026-09-17T12:00:00.000Z');
});

test('a pre-push hook that refuses the push leaves no record of it', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
    queueRowId: 7610,
    project: 'fixture',
    worktreePath: f.repo,
    baselineCommit: f.baseline,
    runToken: RUN_TOKEN,
    launchAttemptId: 'attempt-7610',
    runBranch: 'main',
    queueDbPath: join(f.root, 'queue.db'),
    recordsRoot: f.records,
  });
  const runEnv = { ...cleanGitEnv(), ...recorder.env };
  write(f.originalHook, '#!/bin/sh\nprintf \'ran\\n\' >> ' + JSON.stringify(f.hookLog) + '\nexit 1\n');
  if (process.platform !== 'win32') execFileSync('chmod', ['+x', f.originalHook]);

  write(join(f.repo, 'refused.txt'), 'refused\n');
  git(f.repo, ['add', 'refused.txt']);
  git(f.repo, ['commit', '--no-verify', '-m', '[Fixture] Prompt #7610 — refused push']);
  const result = gitResult(f.repo, ['push', 'origin', 'main'], runEnv);
  assert.notEqual(result.status, 0, 'the chained hook still blocks the push');
  assert.equal(getRecordedRunPushes(7610, { recordsRoot: f.records, runToken: RUN_TOKEN }).length, 0);

  // Nothing was published, so there is nothing to flag: a refusal is not a gap.
  const gap = classifyPushVerificationGap({
    runToken: RUN_TOKEN,
    recordedPushes: getRecordedRunPushes(7610, { recordsRoot: f.records, runToken: RUN_TOKEN }),
    publishedCommits: [],
  });
  assert.equal(gap.detected, false);
  assert.equal(gap.reason, 'no-published-commits');
});

test('the classifier only flags commits a push actually published and the run did not record', () => {
  const covered = 'a'.repeat(40);
  const uncovered = 'b'.repeat(40);

  assert.deepEqual(
    classifyPushVerificationGap({ runToken: 't', recordedPushes: [], publishedCommits: [] }),
    { detected: false, reason: 'no-published-commits', commits: [], recordedPushCount: 0 },
  );

  const clean = classifyPushVerificationGap({
    runToken: 't',
    recordedPushes: [{ runToken: 't', pushedCommits: [covered], refs: [], recordedAt: '2026-09-17T12:00:00.000Z' }],
    publishedCommits: [{ hash: covered }],
  });
  assert.equal(clean.detected, false);
  assert.equal(clean.reason, 'all-commits-covered');

  const partial = classifyPushVerificationGap({
    runToken: 't',
    recordedPushes: [{ runToken: 't', pushedCommits: [covered], refs: [] }],
    publishedCommits: [{ hash: covered }, { hash: uncovered }],
  });
  assert.equal(partial.detected, true);
  assert.deepEqual(partial.commits.map(commit => commit.hash), [uncovered]);

  // A record from a different attempt is not evidence for this one.
  const otherAttempt = classifyPushVerificationGap({
    runToken: 't',
    recordedPushes: [{ runToken: 'other', pushedCommits: [covered], refs: [] }],
    publishedCommits: [{ hash: covered }],
  });
  assert.equal(otherAttempt.detected, true);
  assert.equal(otherAttempt.recordedPushCount, 0);

  // A ref update that names the tip directly covers it even without a range.
  const namedByRef = classifyPushVerificationGap({
    runToken: 't',
    recordedPushes: [{ runToken: 't', pushedCommits: [], refs: [{ localSha: uncovered }] }],
    publishedCommits: [{ hash: uncovered }],
  });
  assert.equal(namedByRef.detected, false);

  assert.equal(pushVerificationGapPatch({ detected: false }), null);
});

test('a run with no recorded pushes still reports no gap when it published nothing', () => {
  const gap = classifyPushVerificationGap({ runToken: 't', recordedPushes: [], publishedCommits: [{ hash: '' }, { hash: 'not-a-hash' }] });
  assert.equal(gap.detected, false);
  assert.equal(gap.reason, 'no-published-commits');
});

test('the recorder runs under node and reads what git gave the hook', async () => {
  // The recorder is a plain CommonJS script with no dependency of its own; the
  // hook shells out to it with ELECTRON_RUN_AS_NODE. Exercise it directly so a
  // syntax error cannot hide behind `|| true` inside the hook.
  const f = fixture();
  try {
    const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
      queueRowId: 7610,
      project: 'fixture',
      worktreePath: f.repo,
      baselineCommit: f.baseline,
      runToken: RUN_TOKEN,
      launchAttemptId: 'attempt-7610',
      runBranch: 'main',
      queueDbPath: join(f.root, 'queue.db'),
      recordsRoot: f.records,
    });
    const refFile = join(f.root, 'refs.txt');
    write(refFile, `refs/heads/main ${f.baseline} refs/heads/main ${'0'.repeat(40)}\n`);
    const recorderPath = join(recorder.runDir, 'record-push.cjs');
    const requestPath = join(recorder.runDir, 'request.json');
    execFileSync(process.execPath, [recorderPath, requestPath, refFile], { encoding: 'utf8' });
    const pushes = getRecordedRunPushes(7610, { recordsRoot: f.records, runToken: RUN_TOKEN });
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].source, 'pre-push-hook');
    assert.deepEqual(pushes[0].pushedCommits, [f.baseline]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a deletion ref records no commits and never throws', async () => {
  const f = fixture();
  try {
    const recorder = await provisionRunCommitRecorder({
    runGit: fixtureRunGit,
      queueRowId: 7610,
      project: 'fixture',
      worktreePath: f.repo,
      baselineCommit: f.baseline,
      runToken: RUN_TOKEN,
      launchAttemptId: 'attempt-7610',
      runBranch: 'main',
      queueDbPath: join(f.root, 'queue.db'),
      recordsRoot: f.records,
    });
    const refFile = join(f.root, 'refs-delete.txt');
    write(refFile, `(delete) ${'0'.repeat(40)} refs/heads/gone ${f.baseline}\n`);
    execFileSync(process.execPath, [join(recorder.runDir, 'record-push.cjs'), join(recorder.runDir, 'request.json'), refFile], { encoding: 'utf8' });
    const pushes = getRecordedRunPushes(7610, { recordsRoot: f.records, runToken: RUN_TOKEN });
    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0].pushedCommits, []);
    assert.equal(pushes[0].refs[0].deletion, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
