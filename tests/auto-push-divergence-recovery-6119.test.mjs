import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';

// Prefer better-sqlite3, fall back to node:sqlite — matching the pattern in
// src/benchmark-apply-project.test.js. `node:sqlite` does not exist in the
// Electron-bundled Node that runs this suite (run-electron-node-test-globs),
// so importing it at module scope failed the whole file.
const DatabaseSync = (() => {
  const req = createRequire(import.meta.url);
  try {
    const BetterSqlite3 = req('better-sqlite3');
    const probe = new BetterSqlite3(':memory:');
    probe.close();
    return BetterSqlite3;
  } catch {
    return req('node:sqlite').DatabaseSync;
  }
})();

import {
  _internal,
  buildAutoPushRecoveryRecord,
  describeAutoPushRecoveryCondition,
  persistAutoPushRecoveryRecord,
  recoverNonFastForwardPush,
} from '../src/auto-push-divergence-recovery.js';
import { recordImmediateAutonomyAlarm } from '../src/autonomy-stall-detector.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  const fixtureArgs = args[0] === 'push' ? [...args, '--no-verify'] : args;
  return execFileSync('git', fixtureArgs, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

function commitFile(cwd, path, content, subject) {
  writeFileSync(join(cwd, path), content);
  git(cwd, ['add', '--', path]);
  git(cwd, ['commit', '-q', '-m', subject]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function fixture() {
  const root = mkdtempSync(join(scratchRoot, 'auto-push-6119-'));
  const remote = join(root, 'remote.git');
  const local = join(root, 'local');
  const peer = join(root, 'peer');
  git(root, ['init', '--bare', '--initial-branch=master', remote]);
  git(root, ['clone', '-q', remote, local]);
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  git(local, ['config', 'core.hooksPath', hooks]);
  git(local, ['config', 'user.name', 'Orbit Test']);
  git(local, ['config', 'user.email', 'orbit-test@example.invalid']);
  commitFile(local, 'shared.txt', 'base\n', 'base');
  git(local, ['push', '-q', '-u', 'origin', 'master']);
  git(root, ['clone', '-q', remote, peer]);
  git(peer, ['config', 'core.hooksPath', hooks]);
  git(peer, ['config', 'user.name', 'Orbit Peer']);
  git(peer, ['config', 'user.email', 'orbit-peer@example.invalid']);
  return { root, remote, local, peer };
}

function runner(cwd, trace = []) {
  return async (args, options = {}) => {
    trace.push([...args]);
    const fixtureArgs = args[0] === 'push' ? [...args, '--no-verify'] : args;
    return spawnSync('git', fixtureArgs, {
      cwd,
      encoding: 'utf8',
      timeout: options.timeoutMs || options.timeout || 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  };
}

test('#6119 non-conflicting two-node divergence integrates from refs, reruns gates, pushes, and records recovery', async () => {
  const fx = fixture();
  try {
    const localCommit = commitFile(fx.local, 'local.txt', 'local\n', 'local prompt');
    commitFile(fx.peer, 'remote.txt', 'remote\n', 'other node');
    git(fx.peer, ['push', '-q', 'origin', 'master']);

    const trace = [];
    const result = await recoverNonFastForwardPush({
      runGit: runner(fx.local, trace), commit: localCommit,
      remote: 'origin', branch: 'master', upstreamRef: 'origin/master',
      delaysMs: [], wait: async () => {}, now: () => '2026-08-08T12:34:56.000Z',
    });

    assert.equal(result.ok, true);
    assert.equal(result.integrated, true);
    assert.equal(result.ahead, 1);
    assert.equal(result.behind, 1);
    git(fx.local, ['fetch', '-q', 'origin', 'master']);
    assert.doesNotThrow(() => git(fx.local, ['merge-base', '--is-ancestor', localCommit, 'origin/master']));

    const mergeAt = trace.findIndex(args => args[0] === 'merge-tree' && args.includes('origin/master'));
    const commitTreeAt = trace.findIndex(args => args[0] === 'commit-tree');
    const pushAt = trace.findIndex(args => args[0] === 'push');
    assert.ok(mergeAt >= 0 && commitTreeAt > mergeAt && pushAt > commitTreeAt, 'ref merge commit is built before push');
    assert.ok(trace.some(args => args[0] === 'update-ref'), 'a clean fast-forward advances the local branch ref');
    assert.equal(git(fx.local, ['rev-parse', 'HEAD']), git(fx.local, ['rev-parse', 'origin/master']));

    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, metadata TEXT, updated_at TEXT)');
    db.prepare('INSERT INTO prompts (id, metadata) VALUES (?, ?)').run(6119, JSON.stringify({ sourceNode: 'Mac' }));
    const record = buildAutoPushRecoveryRecord(result, { branch: 'master', upstream: 'origin/master' });
    assert.equal(persistAutoPushRecoveryRecord(db, 6119, record), true);
    const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 6119').get().metadata);
    assert.equal(metadata.sourceNode, 'Mac');
    assert.equal(metadata.autoPushRecovery.status, 'published');
    assert.equal(metadata.autoPushRecovery.summary, 'Shipped locally, published at 2026-08-08T12:34:56.000Z after 1-attempt recovery.');
    db.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#6119 conflicting divergence stops, raises an AU1-style alarm, and preserves local commits', async () => {
  const fx = fixture();
  try {
    const localCommit = commitFile(fx.local, 'shared.txt', 'local side\n', 'local conflict');
    commitFile(fx.peer, 'shared.txt', 'remote side\n', 'remote conflict');
    git(fx.peer, ['push', '-q', 'origin', 'master']);
    const headBefore = git(fx.local, ['rev-parse', 'HEAD']);

    const result = await recoverNonFastForwardPush({
      runGit: runner(fx.local), commit: localCommit,
      remote: 'origin', branch: 'master', upstreamRef: 'origin/master',
      delaysMs: [], wait: async () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.category, 'integration-conflict');
    assert.deepEqual(result.conflictingPaths, ['shared.txt']);
    assert.equal(result.localCommitsIntact, true);
    assert.equal(git(fx.local, ['rev-parse', 'HEAD']), headBefore);
    assert.doesNotThrow(() => git(fx.local, ['merge-base', '--is-ancestor', localCommit, 'HEAD']));
    assert.equal(git(fx.local, ['status', '--porcelain']), '');

    const db = new DatabaseSync(':memory:');
    const event = recordImmediateAutonomyAlarm(db, {
      conditionId: 'auto-push-divergence', instanceKey: 'orbit:master:origin/master', project: 'orbit',
      entity: 'orbit auto-push on master',
      diagnosis: 'orbit auto-push recovery stopped on branch master against origin/master (ahead=1, behind=1); conflicting paths: shared.txt. Local commits were preserved; AU1 made no repair.',
      metadata: { queueRowId: 6119, branch: 'master', ahead: 1, behind: 1, conflictingPaths: ['shared.txt'] },
    });
    assert.equal(event.type, 'autonomy-stall-alarm');
    const incidents = db.prepare('SELECT * FROM autonomy_stall_incidents').all();
    const entries = buildNeedsYouEntries({ incidents });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'autonomy_alarm');
    assert.match(entries[0].reason, /branch master.*ahead=1, behind=1.*shared\.txt/i);
    db.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#6369 clean ref-only publication advances the local branch ref', async () => {
  const commit = 'a'.repeat(40);
  const commands = [];
  const runGit = async args => {
    commands.push(args);
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${commit}\n`, stderr: '' };
    if (args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'rev-list') return { status: 0, stdout: '0 1\n', stderr: '' };
    if (args[0] === 'cat-file') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'worktree') return { status: 0, stdout: 'worktree /fixture/workspace\nHEAD deadbeef\nbranch refs/heads/orbit/workspace\n\n', stderr: '' };
    if (args[0] === 'update-ref') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'push') return { status: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected git command ${args.join(' ')}`);
  };

  const recovery = await recoverNonFastForwardPush({
    runGit,
    commit,
    remote: 'origin',
    branch: 'master',
    upstreamRef: 'origin/master',
    delaysMs: [],
    wait: async () => {},
  });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.integrationStrategy, 'fast-forward');
  assert.deepEqual(recovery.localRefAdvance, { advanced: true, reason: null, blockingDirtyPaths: [] });
  assert.equal(commands.find(args => args[0] === 'push')[3], 'origin/master:refs/heads/master');
  assert.deepEqual(commands.find(args => args[0] === 'update-ref'), ['update-ref', 'refs/heads/master', 'origin/master', commit]);
  assert.equal(commands.some(args => args.includes('status')), false, 'an unattached canonical ref never consults checkout dirtiness');
});

test('#6768 recovery push accepts a budget longer than thirty seconds without widening its checks', async () => {
  const commit = 'a'.repeat(40);
  const calls = [];
  const runGit = async (args, options = {}) => {
    calls.push({ args: [...args], timeoutMs: options.timeoutMs });
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${commit}\n`, stderr: '' };
    if (args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'rev-list') return { status: 0, stdout: '0 0\n', stderr: '' };
    if (args[0] === 'cat-file' || args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'ls-remote') return { status: 0, stdout: `${commit}\trefs/heads/master\n`, stderr: '' };
    if (args[0] === 'push') {
      const simulatedDurationMs = 30_001;
      if (options.timeoutMs < simulatedDurationMs) {
        return { status: -1, stdout: '', stderr: 'spawnSync git ETIMEDOUT', error: { code: 'ETIMEDOUT' } };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected git command ${args.join(' ')}`);
  };

  const recovery = await recoverNonFastForwardPush({
    runGit,
    commit,
    remote: 'origin',
    branch: 'master',
    upstreamRef: 'origin/master',
    advanceLocalRef: false,
    delaysMs: [],
    pushTimeoutMs: 600_000,
    wait: async () => {},
  });

  assert.equal(recovery.ok, true);
  assert.equal(calls.find(call => call.args[0] === 'push').timeoutMs, 600_000);
  assert.ok(
    calls.filter(call => call.args[0] !== 'push').every(call => call.timeoutMs <= 30_000),
    'recovery checks retain their existing thirty-second-or-shorter budgets',
  );
});

test('#6369 a dirty incoming path blocks local ref advance and records its name', async () => {
  const fx = fixture();
  try {
    commitFile(fx.peer, 'remote.txt', 'remote\n', 'other node');
    git(fx.peer, ['push', '-q', 'origin', 'master']);
    writeFileSync(join(fx.local, 'remote.txt'), 'dirty\n');
    const localHead = git(fx.local, ['rev-parse', 'HEAD']);
    const recovery = await recoverNonFastForwardPush({
      runGit: runner(fx.local), commit: localHead, remote: 'origin', branch: 'master', upstreamRef: 'origin/master', delaysMs: [], wait: async () => {},
    });
    assert.equal(recovery.ok, true);
    assert.equal(recovery.localRefAdvance.advanced, false);
    assert.deepEqual(recovery.localRefAdvance.blockingDirtyPaths, ['remote.txt']);
    assert.match(recovery.localRefAdvance.reason, /this project's checkout is dirty and cannot advance/i);
    assert.match(recovery.localRefAdvance.reason, /Attached worktree/);
    assert.doesNotMatch(recovery.localRefAdvance.reason, /remote\.txt/);
    assert.equal(git(fx.local, ['rev-parse', 'HEAD']), localHead);
    assert.equal(readFileSync(join(fx.local, 'remote.txt'), 'utf8'), 'dirty\n');
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#6986 a clean attached worktree fast-forwards its checkout to the published tip', async () => {
  const fx = fixture();
  try {
    const localTip = git(fx.local, ['rev-parse', 'HEAD']);
    const publishedTip = commitFile(fx.peer, 'published.txt', 'published\n', 'published elsewhere');
    git(fx.peer, ['push', '-q', 'origin', 'master']);
    git(fx.local, ['fetch', '-q', 'origin', 'master']);

    const advanced = await _internal.advanceLocalRefIfSafe({
      runGit: runner(fx.local), branch: 'master', localTip, publishTip: publishedTip,
    });

    assert.equal(advanced.advanced, true);
    assert.equal(git(fx.local, ['rev-parse', 'HEAD']), publishedTip, 'the attached checkout follows its branch ref');
    assert.equal(git(fx.local, ['status', '--porcelain']), '');
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#6986 a dirty attached worktree refuses every ref advance and names the attachment', async () => {
  const fx = fixture();
  try {
    const localTip = git(fx.local, ['rev-parse', 'HEAD']);
    const publishedTip = commitFile(fx.peer, 'published.txt', 'published\n', 'published elsewhere');
    git(fx.peer, ['push', '-q', 'origin', 'master']);
    git(fx.local, ['fetch', '-q', 'origin', 'master']);
    writeFileSync(join(fx.local, 'unrelated-local.txt'), 'dirty\n');

    const advanced = await _internal.advanceLocalRefIfSafe({
      runGit: runner(fx.local), branch: 'master', localTip, publishTip: publishedTip,
    });

    assert.equal(advanced.advanced, false);
    assert.match(advanced.reason, new RegExp(fx.local.replace(/[\\/]/g, '[\\\\/]')));
    assert.deepEqual(advanced.blockingDirtyPaths, ['unrelated-local.txt']);
    assert.equal(git(fx.local, ['rev-parse', 'HEAD']), localTip);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#6369 recovery messages describe counts and only name resolution actions with paths', () => {
  const behind = describeAutoPushRecoveryCondition({ ahead: 0, behind: 1, conflictingPaths: [] });
  assert.match(behind.whatHappened, /out of date/i);
  assert.doesNotMatch(`${behind.whatHappened} ${behind.actionLabel}`, /conflict/i);

  const ahead = describeAutoPushRecoveryCondition({ ahead: 1, behind: 0, conflictingPaths: [] });
  assert.match(`${ahead.whatHappened} ${ahead.actionLabel}`, /unpublished.*push/i);

  const merge = describeAutoPushRecoveryCondition({ ahead: 1, behind: 1, conflictingPaths: [] });
  assert.match(merge.actionLabel, /merge/i);
  assert.doesNotMatch(merge.actionLabel, /resolve/i);

  const conflict = describeAutoPushRecoveryCondition({ ahead: 1, behind: 1, conflictingPaths: ['src/server.js'] });
  assert.match(conflict.actionLabel, /resolve.*src\/server\.js/i);

  const dirty = describeAutoPushRecoveryCondition({
    localRefAdvance: { blockingDirtyPaths: ['notes.txt'] },
  });
  assert.match(dirty.actionLabel, /this project's checkout is dirty and cannot advance/i);
  assert.match(dirty.actionLabel, /notes\.txt/);
});

test('#6369 repeated clean recoveries do not increase behind count', async () => {
  const fx = fixture();
  try {
    for (let cycle = 0; cycle < 3; cycle += 1) {
      commitFile(fx.peer, `remote-${cycle}.txt`, `remote ${cycle}\n`, `peer ${cycle}`);
      git(fx.peer, ['push', '-q', 'origin', 'master']);
      const localHead = git(fx.local, ['rev-parse', 'HEAD']);
      const recovery = await recoverNonFastForwardPush({
        runGit: runner(fx.local), commit: localHead, remote: 'origin', branch: 'master', upstreamRef: 'origin/master', delaysMs: [], wait: async () => {},
      });
      assert.equal(recovery.ok, true);
      assert.equal(recovery.localRefAdvance.advanced, true);
      assert.equal(git(fx.local, ['rev-list', '--left-right', '--count', 'HEAD...origin/master']), '0\t0');
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#6119 automatic recovery exposes no destructive or forced publication path', () => {
  const source = readFileSync(resolve('src/auto-push-divergence-recovery.js'), 'utf8');
  for (const command of ['reset', 'rebase', 'checkout', 'restore', 'stash', 'cherry-pick']) {
    assert.throws(() => _internal.assertRecoveryGitArgsSafe([command, 'HEAD']), /unsafe divergence recovery command/i);
    assert.throws(() => _internal.assertRecoveryGitArgsSafe(['-C', '/attached/worktree', command, 'HEAD']), /unsafe divergence recovery command/i);
  }
  for (const flag of ['--force', '--force-with-lease', '-f']) {
    assert.throws(() => _internal.assertRecoveryGitArgsSafe(['push', flag, 'origin', 'HEAD:refs/heads/master']), /forced push/i);
  }
  assert.match(source, /\['merge-tree', '--write-tree', publishTip, upstreamRef\]/, 'integration is computed without touching a checkout');
  assert.match(source, /'commit-tree', treeHash/, 'the merge commit is built directly from the computed tree');
  assert.match(source, /\['push', '--porcelain', remote, `\$\{publishTip\}:refs\/heads\/\$\{branch\}`\]/, 'push refspec is ordinary, immutable, and explicit');
  assert.match(source, /attachedWorktreeForRef\(worktrees\.stdout, localRef\)/, 'checkout state is resolved from worktree attachment');
  assert.match(source, /\['-C', attached\.path, 'status', '--porcelain=v1', '-z'\]/, 'only the checkout attached to the target ref is inspected');

  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(server, /outcome\.push\?\.category === 'non-fast-forward'[\s\S]*?recoverNonFastForwardPush/);
  assert.match(server, /inspectCommitPublishState\([\s\S]*?commit,[\s\S]*?forceRefresh: true/, 'the original attributed commit is re-inspected after recovery');
});
