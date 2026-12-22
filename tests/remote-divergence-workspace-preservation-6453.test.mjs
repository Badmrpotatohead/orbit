import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import { recoverNonFastForwardPush } from '../src/auto-push-divergence-recovery.js';
import { publishCanonicalCommit } from '../src/canonical-ref-publisher.js';

const scratchRoot = resolve('.orbit/tmp');
const workspaceBranch = 'orbit/workspace';
mkdirSync(scratchRoot, { recursive: true });

function resultGit(cwd, args, { env = {}, input } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
  });
  return { ...result, ok: result.status === 0 };
}

function git(cwd, args, options = {}) {
  const result = resultGit(cwd, args, options);
  assert.equal(result.status, 0, `fixture git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout || '').trim();
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function writePath(root, path, content, mode = null) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  if (mode !== null) chmodSync(target, mode);
}

let temporaryIndexSequence = 0;
function commitFromRef(fx, parent, changes, subject) {
  temporaryIndexSequence += 1;
  const indexPath = join(fx.root, `plumbing-index-${temporaryIndexSequence}`);
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    git(fx.work, ['read-tree', parent], { env });
    for (const [path, content] of Object.entries(changes)) {
      const blob = git(fx.work, ['hash-object', '-w', '--stdin'], { input: content });
      git(fx.work, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
    }
    const tree = git(fx.work, ['write-tree'], { env });
    return git(fx.work, ['commit-tree', tree, '-p', parent, '-m', subject]);
  } finally {
    rmSync(indexPath, { force: true });
  }
}

function commitPeer(fx, changes, subject) {
  for (const [path, content] of Object.entries(changes)) writePath(fx.peer, path, content);
  git(fx.peer, ['add', '--', ...Object.keys(changes)]);
  git(fx.peer, ['commit', '-q', '-m', subject]);
  const commit = git(fx.peer, ['rev-parse', 'HEAD']);
  git(fx.peer, ['push', '-q', 'origin', `${fx.branch}:refs/heads/${fx.branch}`]);
  return commit;
}

function fixture(t, project) {
  const branch = String(project?.gitPublish?.branch || '');
  assert.ok(branch, 'the proof requires a configured gitPublish.branch');
  assert.notEqual(branch, workspaceBranch, 'the configured canonical branch must be distinct from orbit/workspace');
  assert.doesNotMatch(branch, /^(?:main|master)$/, 'the proof requires an arbitrary configured branch');
  const root = mkdtempSync(join(scratchRoot, 'remote-divergence-6453-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const work = join(root, 'work');
  const peer = join(root, 'peer');

  mkdirSync(seed);
  git(root, ['init', '--bare', `--initial-branch=${branch}`, remote]);
  git(seed, ['init', '-q', `--initial-branch=${branch}`]);
  git(seed, ['config', 'user.name', 'Orbit Seed']);
  git(seed, ['config', 'user.email', 'seed@orbit.invalid']);
  for (const [path, content] of Object.entries({
    'shared.txt': 'base\n',
    'conflict.txt': 'base conflict\n',
    'overlap.txt': 'base overlap\n',
    'staged.txt': 'base staged\n',
    'unstaged.txt': 'base unstaged\n',
    'executable.sh': '#!/bin/sh\nexit 0\n',
  })) writePath(seed, path, content, path === 'executable.sh' ? 0o755 : null);
  git(seed, ['add', '--', '.']);
  git(seed, ['commit', '-qm', 'A: common base']);
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', '-q', '-u', 'origin', `${branch}:refs/heads/${branch}`]);

  git(root, ['clone', '-q', remote, work]);
  git(root, ['clone', '-q', remote, peer]);
  for (const clone of [work, peer]) {
    git(clone, ['config', 'user.name', clone === work ? 'Orbit Workspace' : 'Orbit Peer']);
    git(clone, ['config', 'user.email', clone === work ? 'workspace@orbit.invalid' : 'peer@orbit.invalid']);
  }
  const base = git(work, ['rev-parse', `refs/heads/${branch}`]);
  git(work, ['switch', '-q', '-c', workspaceBranch, base]);
  writePath(work, 'workspace-only.txt', 'unique workspace commit\n');
  git(work, ['add', '--', 'workspace-only.txt']);
  git(work, ['commit', '-qm', 'W: workspace-only commit']);
  const workspaceCommit = git(work, ['rev-parse', `refs/heads/${workspaceBranch}`]);

  writePath(work, 'staged.txt', 'workspace staged change\n');
  git(work, ['add', '--', 'staged.txt']);
  writePath(work, 'unstaged.txt', 'workspace unstaged change\n');
  writePath(work, 'overlap.txt', 'workspace overlapping tracked change\n');
  writePath(work, 'canonical-overlap.txt', 'workspace overlapping untracked content\n');
  writePath(work, 'untracked.txt', 'workspace untracked content\n');
  writePath(work, 'executable-untracked.sh', '#!/bin/sh\nexit 7\n', 0o755);
  chmodSync(join(work, 'executable.sh'), 0o644);

  return {
    root,
    remote,
    seed,
    work,
    peer,
    branch,
    canonicalRef: `refs/heads/${branch}`,
    upstreamRef: `origin/${branch}`,
    remoteTrackingRef: `refs/remotes/origin/${branch}`,
    base,
    workspaceCommit,
  };
}

function remoteTip(fx) {
  return git(fx.work, ['ls-remote', '--refs', 'origin', fx.canonicalRef]).split(/\s+/)[0];
}

function refMap(cwd) {
  const output = git(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)']);
  return Object.fromEntries(output.split('\n').filter(Boolean).map(line => {
    const [name, object, symbolicTarget] = line.split('\0');
    return [name, symbolicTarget || object];
  }));
}

function workspaceFiles(fx) {
  const listed = git(fx.work, ['ls-files', '-co', '--exclude-standard', '-z']);
  const paths = listed.split('\0').filter(Boolean).sort();
  return Object.fromEntries(paths.map(path => {
    const bytes = readFileSync(join(fx.work, path));
    return [path, { hash: hash(bytes), mode: statSync(join(fx.work, path)).mode & 0o7777 }];
  }));
}

function snapshot(fx) {
  const indexPath = resolve(fx.work, git(fx.work, ['rev-parse', '--git-path', 'index']));
  const untracked = git(fx.work, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).sort();
  return {
    symbolicHead: git(fx.work, ['symbolic-ref', '-q', 'HEAD']),
    workspaceTip: git(fx.work, ['rev-parse', `refs/heads/${workspaceBranch}`]),
    canonicalTip: git(fx.work, ['rev-parse', fx.canonicalRef]),
    indexHash: hash(readFileSync(indexPath)),
    indexEntries: git(fx.work, ['ls-files', '--stage', '-z']),
    stagedDiff: git(fx.work, ['diff', '--cached', '--binary', '--no-ext-diff']),
    unstagedDiff: git(fx.work, ['diff', '--binary', '--no-ext-diff']),
    trackedDiff: git(fx.work, ['diff', 'HEAD', '--binary', '--no-ext-diff']),
    untracked: Object.fromEntries(untracked.map(path => [path, hash(readFileSync(join(fx.work, path)))])),
    files: workspaceFiles(fx),
    refs: refMap(fx.work),
    remoteCanonicalTip: remoteTip(fx),
  };
}

function finalGraph(fx) {
  return git(fx.work, ['log', '--graph', '--decorate=full', '--format=%h %d %s', '--all', '--max-count=20']);
}

function evidence(label, before, fx) {
  return `${label}; topology before: workspace=${before.workspaceTip}, canonical=${before.canonicalTip}, remote=${before.remoteCanonicalTip}; final ref graph:\n${finalGraph(fx)}`;
}

function assertRefChanges(before, after, allowed, message) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...names].filter(name => before[name] !== after[name]).sort();
  assert.deepEqual(changed.filter(name => !allowed.includes(name)), [], `${message}; changed refs: ${changed.join(', ') || 'none'}`);
}

function assertWorkspacePreserved(fx, before, after, allowedRefChanges, label) {
  const message = evidence(label, before, fx);
  assert.equal(after.symbolicHead, `refs/heads/${workspaceBranch}`, message);
  assert.equal(after.symbolicHead, before.symbolicHead, message);
  assert.equal(after.workspaceTip, before.workspaceTip, message);
  assert.equal(after.indexHash, before.indexHash, message);
  assert.equal(after.indexEntries, before.indexEntries, message);
  assert.equal(after.stagedDiff, before.stagedDiff, message);
  assert.equal(after.unstagedDiff, before.unstagedDiff, message);
  assert.equal(after.trackedDiff, before.trackedDiff, message);
  assert.deepEqual(after.untracked, before.untracked, message);
  assert.deepEqual(after.files, before.files, message);
  assertRefChanges(before.refs, after.refs, allowedRefChanges, message);
  assert.equal(git(fx.work, ['cat-file', '-t', fx.workspaceCommit]), 'commit', message);
  assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', fx.workspaceCommit, fx.canonicalRef]).status, 1, message);
}

function commandName(args) {
  return args[0] === '-C' ? args[2] : args[0];
}

function assertRefOnlyCommands(trace, fx, label) {
  const message = `${label}; commands:\n${trace.map(item => `git ${item.args.join(' ')}`).join('\n')}`;
  const forbidden = new Set(['checkout', 'reset', 'rebase', 'restore', 'stash', 'switch', 'clean']);
  for (const { args } of trace) {
    const command = commandName(args);
    assert.equal(forbidden.has(command), false, message);
    assert.equal(args.some(arg => arg === '-f' || /^--force(?:-with-lease)?(?:=|$)/.test(arg)), false, message);
    assert.equal(args.some(arg => arg === 'HEAD' || /refs\/heads\/(?:main|master)$/.test(arg)), false, message);
    assert.equal(command === 'branch' && args.some(arg => arg === '-d' || arg === '-D'), false, message);
    assert.equal(command === 'update-ref' && args.includes('-d'), false, message);
    if (command === 'update-ref') {
      assert.equal(args[1], fx.canonicalRef, `only the configured canonical ref may be updated; ${message}`);
      assert.equal(args.length, 4, `canonical update-ref must include expected old tip; ${message}`);
    }
    if (command === 'fetch') {
      assert.deepEqual(args, ['fetch', '--quiet', '--no-tags', 'origin', `${fx.canonicalRef}:${fx.remoteTrackingRef}`], message);
    }
    if (command === 'push') {
      assert.match(args.at(-1), new RegExp(`:refs/heads/${fx.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), message);
    }
    if (command === 'rev-parse') assert.ok(args.includes(fx.canonicalRef) || args.includes(`${fx.canonicalRef}^{commit}`), message);
  }
}

function productionRunners(fx, trace, beforeCommand = null) {
  const execute = (cwd, args, options = {}) => {
    trace.push({ cwd, args: [...args] });
    beforeCommand?.(args);
    return resultGit(cwd, args, { env: options.env || {} });
  };
  return {
    publish: execute,
    recovery: async (args, options = {}) => execute(fx.work, args, options),
  };
}

function publishLocalCommit(fx, localCommit, trace, label) {
  const before = snapshot(fx);
  const runners = productionRunners(fx, trace);
  const result = publishCanonicalCommit({
    projectRoot: fx.work,
    canonicalRef: `refs/heads/${fx.branch}`,
    newCommit: localCommit,
    expectedOldCommit: before.canonicalTip,
    caller: `test:${label}`,
    runGit: runners.publish,
  });
  const after = snapshot(fx);
  assert.equal(result.ok, true, `${result.stderr}; ${evidence(label, before, fx)}`);
  assert.equal(result.publicationMode, 'detached-ref-cas', evidence(label, before, fx));
  assert.equal(after.canonicalTip, localCommit, evidence(label, before, fx));
  assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', before.canonicalTip, after.canonicalTip]).status, 0, evidence(label, before, fx));
  assertWorkspacePreserved(fx, before, after, [fx.canonicalRef], label);
  assertRefOnlyCommands(trace, fx, label);
  assert.ok(trace.some(({ args }) => args.join(' ') === 'worktree list --porcelain'), evidence(label, before, fx));
  assert.equal(trace.some(({ args }) => commandName(args) === 'status'), false, evidence(label, before, fx));
}

async function runRecovery(fx, {
  attributedCommit,
  expectedOk = true,
  expectedConflictPaths = [],
  delaysMs = [],
  beforeCommand = null,
  expectedAttempts = 1,
  label,
}) {
  const before = snapshot(fx);
  const trace = [];
  const waits = [];
  const runners = productionRunners(fx, trace, beforeCommand);
  const result = await recoverNonFastForwardPush({
    runGit: runners.recovery,
    commit: attributedCommit,
    remote: 'origin',
    branch: fx.branch,
    upstreamRef: fx.upstreamRef,
    delaysMs,
    wait: async delay => waits.push(delay),
    now: () => '2026-08-16T12:00:00.000Z',
  });
  const after = snapshot(fx);
  const message = evidence(label, before, fx);
  assert.equal(result.ok, expectedOk, `${result.reason || result.category || ''}; ${message}`);
  assert.equal(result.attempts, expectedAttempts, message);
  assertWorkspacePreserved(fx, before, after, [fx.canonicalRef, fx.remoteTrackingRef], label);
  assertRefOnlyCommands(trace, fx, label);
  assert.ok(trace.some(({ args }) => args.join(' ') === `fetch --quiet --no-tags origin ${fx.canonicalRef}:${fx.remoteTrackingRef}`), message);
  assert.equal(trace.some(({ args }) => commandName(args) === 'status'), false, message);
  assert.equal(trace.some(({ args }) => commandName(args) === 'symbolic-ref'), false, message);
  assert.equal(trace.some(({ args }) => commandName(args) === 'rev-parse' && args.includes('HEAD')), false, message);

  if (expectedOk) {
    assert.equal(result.localRefAdvance.advanced, beforeCommand?.expectCasLoss !== true, message);
    assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', attributedCommit, after.remoteCanonicalTip]).status, 0, message);
    assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', before.remoteCanonicalTip, after.remoteCanonicalTip]).status, 0, message);
    assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', before.canonicalTip, after.canonicalTip]).status, 0, message);
  } else {
    assert.equal(result.category, 'integration-conflict', message);
    assert.deepEqual(result.conflictingPaths, expectedConflictPaths, message);
    assert.equal(after.canonicalTip, before.canonicalTip, message);
    assert.equal(after.remoteCanonicalTip, before.remoteCanonicalTip, message);
    assert.equal(trace.some(({ args }) => commandName(args) === 'push'), false, message);
  }
  return { before, after, result, trace, waits, message };
}

const configuredProject = Object.freeze({
  gitPublish: Object.freeze({ branch: 'release/proof-6453' }),
});

test('#6453 real-Git publication and divergence recovery preserve an unattached dirty workspace', async t => {
  await t.test('detached canonical publication rejects a non-descendant without changing workspace or refs', t => {
    const fx = fixture(t, configuredProject);
    const unrelatedTree = git(fx.work, ['mktree'], { input: '' });
    const unrelatedCommit = git(fx.work, ['commit-tree', unrelatedTree, '-m', 'unrelated root']);
    const before = snapshot(fx);
    const trace = [];
    const runners = productionRunners(fx, trace);
    const result = publishCanonicalCommit({
      projectRoot: fx.work,
      canonicalRef: fx.canonicalRef,
      newCommit: unrelatedCommit,
      expectedOldCommit: before.canonicalTip,
      caller: 'test:non-fast-forward-proof',
      runGit: runners.publish,
    });
    const after = snapshot(fx);
    const message = evidence('non-fast-forward detached publication', before, fx);
    assert.equal(result.ok, false, message);
    assert.equal(result.code, 'CANONICAL_PUBLISH_NOT_FAST_FORWARD', message);
    assertWorkspacePreserved(fx, before, after, [], 'non-fast-forward detached publication');
    assert.equal(after.canonicalTip, before.canonicalTip, message);
    assert.equal(after.remoteCanonicalTip, before.remoteCanonicalTip, message);
    assertRefOnlyCommands(trace, fx, 'non-fast-forward detached publication');
    assert.equal(trace.some(({ args }) => commandName(args) === 'update-ref'), false, message);
  });

  await t.test('local canonical ref ahead and remote behind, with unrelated workspace dirt', async t => {
    const fx = fixture(t, configuredProject);
    const localCommit = commitFromRef(fx, fx.base, { 'local-only.txt': 'L\n' }, 'L: local canonical');
    const publishTrace = [];
    publishLocalCommit(fx, localCommit, publishTrace, 'local-ahead publication');
    const proof = await runRecovery(fx, { attributedCommit: localCommit, label: 'local ahead / remote behind' });
    assert.equal(proof.result.ahead, 1, proof.message);
    assert.equal(proof.result.behind, 0, proof.message);
  });

  await t.test('remote canonical ref ahead and local behind', async t => {
    const fx = fixture(t, configuredProject);
    const remoteCommit = commitPeer(fx, { 'remote-only.txt': 'R\n' }, 'R: remote canonical');
    const proof = await runRecovery(fx, { attributedCommit: fx.base, label: 'remote ahead / local behind' });
    assert.equal(proof.result.ahead, 0, proof.message);
    assert.equal(proof.result.behind, 1, proof.message);
    assert.equal(proof.after.canonicalTip, remoteCommit, proof.message);
  });

  await t.test('both sides diverged with non-conflicting changes and unrelated workspace dirt', async t => {
    const fx = fixture(t, configuredProject);
    const localCommit = commitFromRef(fx, fx.base, { 'local-only.txt': 'L\n' }, 'L: local canonical');
    const remoteCommit = commitPeer(fx, { 'remote-only.txt': 'R\n' }, 'R: remote canonical');
    publishLocalCommit(fx, localCommit, [], 'non-conflicting local publication');
    const proof = await runRecovery(fx, { attributedCommit: localCommit, label: 'both ahead and behind / non-conflicting' });
    assert.equal(proof.result.ahead, 1, proof.message);
    assert.equal(proof.result.behind, 1, proof.message);
    assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', remoteCommit, proof.after.remoteCanonicalTip]).status, 0, proof.message);
  });

  await t.test('both sides diverged with conflicting changes fail with named paths and no partial mutation', async t => {
    const fx = fixture(t, configuredProject);
    const localCommit = commitFromRef(fx, fx.base, { 'conflict.txt': 'local conflict\n' }, 'L: local conflict');
    commitPeer(fx, { 'conflict.txt': 'remote conflict\n' }, 'R: remote conflict');
    publishLocalCommit(fx, localCommit, [], 'conflicting local publication');
    const proof = await runRecovery(fx, {
      attributedCommit: localCommit,
      expectedOk: false,
      expectedConflictPaths: ['conflict.txt'],
      label: 'both ahead and behind / conflicting',
    });
    assert.equal(proof.result.pushAttempted, false, proof.message);
  });

  await t.test('tracked and untracked workspace paths overlapping canonical changes do not gate unattached recovery', async t => {
    const fx = fixture(t, configuredProject);
    const localCommit = commitFromRef(fx, fx.base, {
      'overlap.txt': 'canonical tracked value\n',
      'canonical-overlap.txt': 'canonical committed value\n',
    }, 'L: overlapping canonical paths');
    commitPeer(fx, { 'remote-only.txt': 'R\n' }, 'R: remote canonical');
    publishLocalCommit(fx, localCommit, [], 'overlapping-path publication');
    const proof = await runRecovery(fx, { attributedCommit: localCommit, label: 'overlapping dirty paths' });
    assert.equal(proof.result.localRefAdvance.advanced, true, proof.message);
    assert.deepEqual(proof.result.localRefAdvance.blockingDirtyPaths, [], proof.message);
  });

  await t.test('a competing canonical compare-and-swap advance wins after remote publication', async t => {
    const fx = fixture(t, configuredProject);
    const localCommit = commitFromRef(fx, fx.base, { 'local-only.txt': 'L\n' }, 'L: local canonical');
    commitPeer(fx, { 'remote-only.txt': 'R\n' }, 'R: remote canonical');
    publishLocalCommit(fx, localCommit, [], 'CAS-race local publication');
    const competitor = commitFromRef(fx, localCommit, { 'competitor.txt': 'competing canonical advance\n' }, 'C: competing canonical advance');
    let injected = false;
    const race = args => {
      if (!injected && commandName(args) === 'update-ref' && args[1] === fx.canonicalRef) {
        injected = true;
        git(fx.work, ['update-ref', fx.canonicalRef, competitor, localCommit]);
      }
    };
    race.expectCasLoss = true;
    const proof = await runRecovery(fx, { attributedCommit: localCommit, beforeCommand: race, label: 'competing local CAS advance' });
    assert.equal(proof.after.canonicalTip, competitor, proof.message);
    assert.match(proof.result.localRefAdvance.reason, /did not advance/i, proof.message);
  });

  await t.test('a remote race retries once, integrates the new fetched tip, and stops deterministically', async t => {
    const fx = fixture(t, configuredProject);
    const localCommit = commitFromRef(fx, fx.base, { 'local-only.txt': 'L\n' }, 'L: local canonical');
    commitPeer(fx, { 'remote-only.txt': 'R\n' }, 'R: remote canonical');
    publishLocalCommit(fx, localCommit, [], 'retry local publication');

    git(fx.work, ['fetch', '-q', 'origin', `${fx.canonicalRef}:${fx.remoteTrackingRef}`]);
    const remoteBefore = remoteTip(fx);
    const racingRemoteCommit = commitFromRef(fx, remoteBefore, { 'remote-race.txt': 'remote moved during push\n' }, 'R2: remote race');
    git(fx.work, ['push', '-q', 'origin', `${racingRemoteCommit}:refs/heads/race-staging-6453`]);
    git(fx.root, [`--git-dir=${fx.remote}`, 'update-ref', '-d', 'refs/heads/race-staging-6453']);
    let injected = false;
    const race = args => {
      if (!injected && commandName(args) === 'push') {
        injected = true;
        git(fx.root, [`--git-dir=${fx.remote}`, 'update-ref', fx.canonicalRef, racingRemoteCommit, remoteBefore]);
      }
    };
    const proof = await runRecovery(fx, {
      attributedCommit: localCommit,
      beforeCommand: race,
      delaysMs: [0],
      expectedAttempts: 2,
      label: 'bounded deterministic remote race',
    });
    assert.deepEqual(proof.waits, [0], proof.message);
    assert.equal(proof.trace.filter(({ args }) => commandName(args) === 'push').length, 2, proof.message);
    assert.equal(resultGit(fx.work, ['merge-base', '--is-ancestor', racingRemoteCommit, proof.after.remoteCanonicalTip]).status, 0, proof.message);
  });
});
