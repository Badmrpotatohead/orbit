// Detached-HEAD push regression (2026-07-19).
//
// The Orbit runtime runs on a DETACHED HEAD as its normal state. The publish
// path used to `if (tracked.detached) return skipped('detached-head')`, so the
// runtime NEVER pushed its own commits — every finished run piled up local-only
// and read as COMMITTED_NOT_PUSHED (the 6-day #5116 "unpushed backlog"). A
// detached HEAD does not prevent pushing an explicit commit: the refspec
// `<commit>:refs/heads/<branch>` names the commit and target directly. These
// tests prove the push now happens when detached, targeting the configured
// canonical branch rather than deriving authority from checkout HEAD.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectCommitPublishState, pushCommitForPolicy, resolveRemoteDefaultBranch } from '../src/git-publish-state.js';

const COMMIT = 'a'.repeat(40);

// A scripted runGit: maps arg-signatures to canned results.
function makeRunGit(routes) {
  const calls = [];
  const runGit = async (args) => {
    calls.push(args.join(' '));
    for (const [match, result] of routes) {
      if (match(args)) return { status: 0, stdout: '', stderr: '', ...result };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { runGit, calls };
}

test('resolveRemoteDefaultBranch derives origin/master from the remote HEAD', async () => {
  const { runGit } = makeRunGit([
    [a => a[0] === 'remote', { stdout: 'origin\n' }],
    [a => a[0] === 'symbolic-ref' && a.includes('refs/remotes/origin/HEAD'), { stdout: 'origin/master\n' }],
  ]);
  const r = await resolveRemoteDefaultBranch({ cwd: 'X', runGit });
  assert.deepEqual(r, { remote: 'origin', branch: 'master' });
});

test('detached HEAD still pushes the explicit commit to the configured canonical branch', async () => {
  const { runGit, calls } = makeRunGit([
    [a => a[0] === 'push', { status: 0, stdout: 'To github\n' }],
  ]);
  const push = await pushCommitForPolicy({
    cwd: 'X',
    commit: COMMIT,
    project: { gitPublish: { mode: 'push-upstream', branch: 'release', remote: 'origin' } },
    runGit,
  });
  assert.equal(push.attempted, true, 'push must be attempted when detached (not skipped)');
  assert.equal(push.exitCode, 0);
  assert.equal(push.branch, 'release');
  const pushCall = calls.find(c => c.startsWith('push '));
  assert.ok(pushCall.includes(`${COMMIT}:refs/heads/release`), `refspec must target the configured branch: ${pushCall}`);
  assert.equal(calls.some(call => /symbolic-ref .*HEAD|abbrev-ref HEAD/.test(call)), false);
});

test('push-upstream without configured branch fails closed without reading checkout HEAD', async () => {
  const { runGit, calls } = makeRunGit([]);
  const push = await pushCommitForPolicy({
    cwd: 'X', commit: COMMIT, project: { gitPublish: { mode: 'push-upstream' } }, runGit,
  });
  assert.equal(push.attempted, false);
  assert.equal(push.category, 'no-upstream');
  assert.equal(calls.some(call => /symbolic-ref .*HEAD|abbrev-ref HEAD/.test(call)), false);
});

test('publish inspection measures configured refs when a different workspace branch is checked out', async () => {
  const { runGit, calls } = makeRunGit([
    [a => a[0] === 'cat-file', { status: 0 }],
    [a => a[0] === 'fetch', { status: 0 }],
    [a => a[0] === 'rev-parse' && a[1] === 'origin/release', { status: 0, stdout: `${'b'.repeat(40)}\n` }],
    [a => a[0] === 'rev-list', { status: 0, stdout: '0\n' }],
    [a => a[0] === 'merge-base', { status: 0 }],
  ]);

  const inspected = await inspectCommitPublishState({
    cwd: 'X',
    commit: COMMIT,
    project: { gitPublish: { mode: 'push-upstream', branch: 'release', remote: 'origin' } },
    runGit,
    forceRefresh: true,
  });

  assert.equal(inspected.state, 'SHIPPED');
  assert.equal(inspected.upstream.branch, 'release');
  assert.equal(calls.some(call => /(^|\s)HEAD($|\s|\.\.)/.test(call)), false, calls.join('\n'));
  assert.ok(calls.includes('rev-list --count origin/release..refs/heads/release'));
  assert.ok(calls.includes('rev-list --count refs/heads/release..origin/release'));
});
