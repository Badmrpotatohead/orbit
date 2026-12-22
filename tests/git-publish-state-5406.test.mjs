import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PUBLISH_STATES,
  assertAutomaticGitArgsSafe,
  inspectCommitPublishState,
  normalizeGitPublishPolicy,
  pushCommitForPolicy,
  redactGitDiagnostic,
} from '../src/git-publish-state.js';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
let repoCounter = 0;

function result(code = 0, stdout = '', stderr = '') {
  return { code, status: code, stdout, stderr };
}

function fakeGit({ remote = 'origin', branch = 'main', contains = true, fetchCode = 0, detached = false, noUpstream = false, pushResult = null } = {}) {
  const calls = [];
  const runGit = async (args) => {
    calls.push(args);
    const joined = args.join(' ');
    if (args[0] === 'symbolic-ref') return detached ? result(1, '', 'detached HEAD') : result(0, `${branch}\n`);
    if (joined === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return noUpstream ? result(1, '', 'no upstream') : result(0, `${remote}/${branch}\n`);
    if (joined === 'rev-parse --symbolic-full-name @{upstream}') return noUpstream ? result(1) : result(0, `refs/remotes/${remote}/${branch}\n`);
    if (joined === `config --get branch.${branch}.remote`) return noUpstream ? result(1) : result(0, `${remote}\n`);
    if (joined === `config --get branch.${branch}.merge`) return noUpstream ? result(1) : result(0, `refs/heads/${branch}\n`);
    if (args[0] === 'cat-file') return result(0);
    if (joined === `merge-base --is-ancestor ${COMMIT_A} HEAD` || joined === `merge-base --is-ancestor ${COMMIT_B} HEAD`) return result(0);
    if (args[0] === 'fetch') return fetchCode === 0 ? result(0) : result(fetchCode, '', 'fatal: could not resolve host github.example');
    if (joined === `rev-parse ${remote}/${branch}`) return result(0, `${'c'.repeat(40)}\n`);
    if (joined === `rev-list --count ${remote}/${branch}..HEAD`) return result(0, '1\n');
    if (joined === `rev-list --count HEAD..${remote}/${branch}`) return result(0, '0\n');
    if (joined === `merge-base --is-ancestor ${COMMIT_A} ${remote}/${branch}` || joined === `merge-base --is-ancestor ${COMMIT_B} ${remote}/${branch}`) return result(contains ? 0 : 1);
    if (args[0] === 'push') return pushResult || result(0, 'ok\n');
    throw new Error(`Unexpected git call: ${joined}`);
  };
  return { runGit, calls };
}

function cwd(label) {
  repoCounter += 1;
  return `C:/repo/${label}-${repoCounter}`;
}

test('tracked upstream supports main/master and non-origin remotes without guessing', async () => {
  for (const [remote, branch] of [['origin', 'main'], ['origin', 'master'], ['company', 'release/7']]) {
    const git = fakeGit({ remote, branch, contains: true });
    const inspected = await inspectCommitPublishState({ cwd: cwd(branch), commit: COMMIT_A, runGit: git.runGit });
    assert.equal(inspected.state, PUBLISH_STATES.SHIPPED);
    assert.equal(inspected.upstream.ref, `${remote}/${branch}`);
    assert.equal(inspected.upstream.remote, remote);
    assert.equal(inspected.upstream.branch, branch);
    const fetch = git.calls.find(args => args[0] === 'fetch');
    assert.deepEqual(fetch, ['fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  }
});

test('no upstream, detached HEAD, remote absence, and fetch failure remain distinct', async () => {
  const noUpstream = fakeGit({ noUpstream: true });
  assert.equal((await inspectCommitPublishState({ cwd: cwd('none'), commit: COMMIT_A, runGit: noUpstream.runGit })).state, PUBLISH_STATES.COMMITTED_NO_UPSTREAM);

  const detached = fakeGit({ detached: true });
  const detachedState = await inspectCommitPublishState({ cwd: cwd('detached'), commit: COMMIT_A, runGit: detached.runGit });
  assert.equal(detachedState.state, PUBLISH_STATES.COMMITTED_NO_UPSTREAM);
  assert.equal(detachedState.upstream.detached, true);

  const absent = fakeGit({ contains: false });
  assert.equal((await inspectCommitPublishState({ cwd: cwd('absent'), commit: COMMIT_A, runGit: absent.runGit })).state, PUBLISH_STATES.COMMITTED_NOT_PUSHED);

  const unavailable = fakeGit({ fetchCode: 128 });
  const unavailableState = await inspectCommitPublishState({ cwd: cwd('unavailable'), commit: COMMIT_A, runGit: unavailable.runGit });
  assert.equal(unavailableState.state, PUBLISH_STATES.REMOTE_STATUS_UNKNOWN);
  assert.equal(unavailable.calls.some(args => args[0] === 'merge-base' && args.at(-1) === 'origin/main'), false, 'stale ref must not be consulted after fetch failure');
});

test('remote health is single-flight/cached for several attributed commits', async () => {
  const git = fakeGit({ contains: true });
  const repo = cwd('many');
  const [a, b] = await Promise.all([
    inspectCommitPublishState({ cwd: repo, commit: COMMIT_A, runGit: git.runGit }),
    inspectCommitPublishState({ cwd: repo, commit: COMMIT_B, runGit: git.runGit }),
  ]);
  assert.equal(a.state, PUBLISH_STATES.SHIPPED);
  assert.equal(b.state, PUBLISH_STATES.SHIPPED);
  assert.equal(git.calls.filter(args => args[0] === 'fetch').length, 1);
});

test('push policy is opt-in, missing canonical targets never push, and structured stderr is redacted', async () => {
  assert.equal(normalizeGitPublishPolicy({}).mode, 'commit-only');
  const commitOnly = fakeGit();
  const skipped = await pushCommitForPolicy({ cwd: cwd('commit-only'), commit: COMMIT_A, runGit: commitOnly.runGit });
  assert.equal(skipped.attempted, false);
  assert.equal(commitOnly.calls.some(args => args[0] === 'push'), false);

  const unconfigured = fakeGit({ detached: true });
  const unconfiguredPush = await pushCommitForPolicy({
    cwd: cwd('unconfigured-push'),
    commit: COMMIT_A,
    project: { gitPublish: { mode: 'push-upstream' } },
    runGit: unconfigured.runGit,
  });
  assert.equal(unconfiguredPush.category, 'no-upstream');
  assert.equal(unconfigured.calls.some(args => args[0] === 'push'), false);

  const failed = fakeGit({ pushResult: result(128, '', 'fatal: https://alice:supersecret@example.test/repo: authentication failed') });
  const push = await pushCommitForPolicy({
    cwd: cwd('push-fail'),
    commit: COMMIT_A,
    project: { gitPublish: { mode: 'push-upstream', branch: 'master', remote: 'origin' } },
    runGit: failed.runGit,
    maxTransientRetries: 0,
  });
  assert.equal(push.attempted, true);
  assert.equal(push.category, 'auth-failed');
  assert.equal(push.exitCode, 128);
  assert.doesNotMatch(push.stderrSummary, /alice|supersecret/);
  assert.match(push.stderrSummary, /\[redacted\]@example\.test/);
});

test('push honors an explicit pushTimeoutMs instead of falling back to the 30s policy default', async () => {
  // #10.42-week regression: reference-curation's queue runner never passed
  // pushTimeoutMs, so pushCommitForPolicy fell back to
  // policy.fetchTimeoutMs (30s) — far below the pre-push hook's documented
  // 3-minute budget — and every curation push was killed mid-hook.
  const seenTimeouts = [];
  const runGit = async (args, _cwd, options) => {
    if (args[0] === 'push') {
      seenTimeouts.push(options?.timeoutMs ?? options?.timeout ?? null);
      return result(0, 'ok\n');
    }
    return result(0);
  };
  const project = { gitPublish: { mode: 'push-upstream', branch: 'master', remote: 'origin' } };

  await pushCommitForPolicy({ cwd: cwd('push-timeout-explicit'), commit: COMMIT_A, project, runGit, pushTimeoutMs: 580_000 });
  assert.equal(seenTimeouts.at(-1), 580_000);

  await pushCommitForPolicy({ cwd: cwd('push-timeout-default'), commit: COMMIT_A, project, runGit });
  assert.equal(seenTimeouts.at(-1), 30_000);

  await pushCommitForPolicy({ cwd: cwd('push-timeout-floor'), commit: COMMIT_A, project, runGit, pushTimeoutMs: 1 });
  assert.equal(seenTimeouts.at(-1), 15_000);
});

test('local-only policy resolves explicitly and diagnostics/tripwire are safe', async () => {
  const git = fakeGit();
  const inspected = await inspectCommitPublishState({
    cwd: cwd('local-only'),
    commit: COMMIT_A,
    project: { gitPublish: { mode: 'disabled' } },
    runGit: git.runGit,
  });
  assert.equal(inspected.state, PUBLISH_STATES.LOCAL_ONLY_COMPLETE);
  assert.equal(git.calls.some(args => args[0] === 'fetch' || args[0] === 'push'), false);
  assert.doesNotMatch(redactGitDiagnostic('https://u:p@example.test ghp_abcdefghijklmnopqrstuvwxyz'), /u:p|ghp_/);
  for (const command of ['reset', 'rebase', 'merge', 'pull', 'stash', 'cherry-pick']) {
    assert.throws(() => assertAutomaticGitArgsSafe([command]), /rejected/);
  }
  assert.throws(() => assertAutomaticGitArgsSafe(['push', '--force-with-lease', 'origin']), /force push/);
});

test('automatic server finalizer contains no destructive recovery command', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function safeFinalizeGitPush');
  const end = source.indexOf('async function _confirmRemoteContainmentForCommit', start);
  const block = source.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(block, /\['(?:pull|reset|rebase|merge|stash|cherry-pick)'/);
  assert.doesNotMatch(block, /--force(?:-with-lease)?/);
  assert.match(block, /publishAndInspectCommit/);

  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /remoteUnavailable\s*\? 'Could not check for updates/);
  assert.match(dashboard, /aheadCount > 0\s*\? .+saved change.+backed up/);
  assert.match(dashboard, /pw-git-remote-health.+role="status".+aheadBehind/);
  assert.match(dashboard, /totalDirtyFiles/);

  const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.doesNotMatch(queue, /originVerified = publish\?\.state === 'SHIPPED'/);
  assert.match(queue, /canonicalLocalVerified/);
  assert.match(queue, /setCanonicalPublishState/);

  const queueRoutes = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assert.doesNotMatch(queueRoutes, /\['pull', '--rebase'\]/);
});
