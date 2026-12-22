// #6066 — the startup sync must never discard an unpushed commit.
//
// These run against real scratch clones (not a mocked git) because the whole
// point of the prompt is that a reflog-only "preserved" is not preservation.
// Every assertion checks reachability from a real ref.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DEFAULT_REF, planStartupSync, resolveStartupPublishPolicy, resolveStartupWorkspacePolicy, runStartupSync, salvageBranchName, parseRemoteRef } from '../src/startup-git-sync.js';
import {
  buildSalvageOperatorNotice,
  consumeSalvageNotices,
  describeSalvageNotice,
  recordSalvageNotice,
  salvageNoticePath,
} from '../src/startup-git-salvage-notices.js';

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'orbit-test',
  GIT_AUTHOR_EMAIL: 'orbit@test.local',
  GIT_COMMITTER_NAME: 'orbit-test',
  GIT_COMMITTER_EMAIL: 'orbit@test.local',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
};
const scratchRoot = resolve('.orbit/tmp');
const fixtureRoots = new Set();
mkdirSync(scratchRoot, { recursive: true });
test.after(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  return { ok: result.status === 0, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function gitRunner(cwd) {
  return (args) => git(cwd, args);
}

function mustGit(cwd, args) {
  const result = git(cwd, args);
  assert.ok(result.ok, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result;
}

/** origin (bare) + two clones: `upstream` publishes, `local` is the launcher node. */
function scratchClones() {
  const root = mkdtempSync(join(scratchRoot, 'orbit-6066-'));
  fixtureRoots.add(root);
  const originPath = join(root, 'origin.git');
  mustGit(root, ['init', '--quiet', '--bare', '--initial-branch=master', originPath]);

  const upstream = join(root, 'upstream');
  mustGit(root, ['clone', '--quiet', originPath, upstream]);
  mustGit(upstream, ['checkout', '--quiet', '-B', 'master']);
  writeFileSync(join(upstream, 'base.txt'), 'base\n');
  mustGit(upstream, ['add', 'base.txt']);
  mustGit(upstream, ['commit', '--quiet', '-m', 'base']);
  mustGit(upstream, ['push', '--quiet', 'origin', 'master']);

  const local = join(root, 'local');
  mustGit(root, ['clone', '--quiet', originPath, local]);
  mustGit(local, ['checkout', '--quiet', '-B', 'master', 'origin/master']);
  return { root, originPath, upstream, local };
}

function publishUpstream(upstream, name) {
  writeFileSync(join(upstream, `${name}.txt`), `${name}\n`);
  mustGit(upstream, ['add', `${name}.txt`]);
  mustGit(upstream, ['commit', '--quiet', '-m', `upstream ${name}`]);
  mustGit(upstream, ['push', '--quiet', 'origin', 'master']);
}

function commitLocal(local, name) {
  writeFileSync(join(local, `${name}.txt`), `${name}\n`);
  mustGit(local, ['add', `${name}.txt`]);
  mustGit(local, ['commit', '--quiet', '-m', `local ${name}`]);
  return mustGit(local, ['rev-parse', 'HEAD']).stdout.trim();
}

function branches(local) {
  return mustGit(local, ['branch', '--list', '--format=%(refname:short)']).stdout
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function indexBytes(local) {
  const path = mustGit(local, ['rev-parse', '--git-path', 'index']).stdout.trim();
  return readFileSync(path.startsWith('/') ? path : join(local, path));
}

/** Is `sha` reachable from any ref? This is the real "did we lose it" question. */
function reachableFromAnyRef(local, sha) {
  const result = git(local, ['branch', '--all', '--contains', sha]);
  return result.ok && Boolean(result.stdout.trim());
}

function noticeSink() {
  const notices = [];
  return { notices, notify: notice => notices.push(notice) };
}

// ── plan (pure) ────────────────────────────────────────────────────────────
test('planStartupSync: nothing ahead and nothing behind is a no-op', () => {
  assert.deepEqual(planStartupSync({ ahead: 0, behind: 0 }).action, 'noop');
});

test('planStartupSync: behind only fast-forwards and never salvages', () => {
  const plan = planStartupSync({ ahead: 0, behind: 3 });
  assert.equal(plan.action, 'fast-forward');
  assert.equal(plan.salvage, false);
});

test('planStartupSync: unpushed commits salvage, and prefer rebase over reset when clean', () => {
  assert.deepEqual(
    { ...planStartupSync({ ahead: 2, behind: 1, dirty: false }), reason: undefined },
    { action: 'rebase', salvage: true, reason: undefined },
  );
  assert.equal(planStartupSync({ ahead: 2, behind: 1, dirty: true }).action, 'reset');
});

test('planStartupSync keeps all four startup decision-table branches unchanged', () => {
  assert.deepEqual([
    planStartupSync({ ahead: 0, behind: 0, dirty: false }).action,
    planStartupSync({ ahead: 0, behind: 2, dirty: false }).action,
    planStartupSync({ ahead: 2, behind: 1, dirty: false }).action,
    planStartupSync({ ahead: 2, behind: 1, dirty: true }).action,
  ], ['noop', 'fast-forward', 'rebase', 'reset']);
});

test('startup publish policy is taken only from the project registered at this checkout path', () => {
  const cwd = join(scratchRoot, 'orbit-policy-fixture');
  const policy = { mode: 'push-upstream', remote: 'origin', branch: 'master' };
  assert.deepEqual(resolveStartupPublishPolicy({
    projects: {
      other: { path: join(scratchRoot, 'other'), gitPublish: { mode: 'commit-only' } },
      orbit: { path: cwd, gitPublish: policy },
    },
  }, cwd), policy);
  assert.equal(resolveStartupPublishPolicy({ projects: {} }, cwd), null);
});

test('a configured workspace is handed to the lifecycle reconciler without push or salvage', () => {
  const cwd = join(scratchRoot, 'workspace-policy-fixture');
  const config = { projects: { orbit: {
    path: cwd,
    gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'published/startup-v3' },
    settings: { worktree: { workspaceBranch: 'developer/startup-v3' } },
  } } };
  const workspacePolicy = resolveStartupWorkspacePolicy(config, cwd);
  const calls = [];
  const notices = [];
  const outcome = runStartupSync({
    git: (...args) => { calls.push(args); throw new Error('Git must not run'); },
    publishPolicy: resolveStartupPublishPolicy(config, cwd),
    workspacePolicy,
    notify: notice => notices.push(notice),
    log: () => {},
  });
  assert.equal(outcome.action, 'workspace-lifecycle-deferred');
  assert.equal(outcome.workspaceBranch, 'developer/startup-v3');
  assert.equal(outcome.canonicalBranch, 'published/startup-v3');
  assert.equal(outcome.pushAttempt.attempted, false);
  assert.equal(outcome.salvageBranch, null);
  assert.deepEqual(calls, []);
  assert.deepEqual(notices, []);
});

test('salvage branch name is a legal refname carrying the ISO timestamp', () => {
  const name = salvageBranchName('2026-08-06T23:07:33.123Z');
  assert.equal(name, 'salvage/startup-reset-2026-08-06T23-07-33-123Z');
  assert.ok(!name.includes(':'), 'refnames cannot contain a colon');
});

test('parseRemoteRef rejects anything that is not <remote>/<branch>', () => {
  assert.equal(parseRemoteRef('master'), null);
  assert.equal(parseRemoteRef('origin/'), null);
  assert.deepEqual(parseRemoteRef(DEFAULT_REF), { ref: 'origin/master', remote: 'origin', branch: 'master' });
});

// ── the regression itself ──────────────────────────────────────────────────
test('unpushed commits survive a startup sync that would otherwise reset them away', () => {
  const { upstream, local } = scratchClones();
  // Upstream moves AND we have local commits: divergence, the 2026-08-06 shape.
  publishUpstream(upstream, 'remote-one');
  const lost1 = commitLocal(local, 'prompt-a');
  const lost2 = commitLocal(local, 'prompt-b');
  // A conflicting local edit to the same file forces the reset fallback path.
  writeFileSync(join(local, 'remote-one.txt'), 'diverged\n');
  mustGit(local, ['add', 'remote-one.txt']);
  mustGit(local, ['commit', '--quiet', '-m', 'local conflicting']);
  const lost3 = mustGit(local, ['rev-parse', 'HEAD']).stdout.trim();

  const logs = [];
  const sink = noticeSink();
  const outcome = runStartupSync({
    git: gitRunner(local),
    ref: 'origin/master',
    cwd: local,
    nowIso: '2026-08-06T23:07:33.000Z',
    log: message => logs.push(message),
    notify: sink.notify,
  });

  assert.equal(outcome.ahead, 3);
  assert.ok(outcome.salvageBranch, 'a salvage branch must exist');
  assert.ok(branches(local).includes(outcome.salvageBranch), 'salvage branch must be a real branch');
  for (const sha of [lost1, lost2, lost3]) {
    assert.ok(reachableFromAnyRef(local, sha), `commit ${sha.slice(0, 8)} must stay reachable from a ref`);
  }
  assert.ok(
    logs.some(line => /^\[startup-git\] preserved 3 unpushed commit\(s\) on salvage\//.test(line)),
    `expected the loud preserved log line, got: ${logs.join(' | ')}`,
  );
  assert.equal(sink.notices.length, 1);
  assert.equal(sink.notices[0].commitCount, 3);
  assert.equal(sink.notices[0].salvageBranch, outcome.salvageBranch);
});

test('a clean divergence is parked and reports an explicit rebase action', () => {
  const { upstream, local } = scratchClones();
  publishUpstream(upstream, 'remote-one');
  const mine = commitLocal(local, 'prompt-a');

  const outcome = runStartupSync({
    git: gitRunner(local), ref: 'origin/master', cwd: local,
    nowIso: '2026-08-06T23:07:33.000Z', log: () => {}, notify: () => {},
  });

  assert.equal(outcome.action, 'operator-action-required');
  assert.equal(outcome.plannedAction, 'rebase');
  assert.equal(outcome.operatorAction.command, 'git rebase origin/master');
  assert.ok(reachableFromAnyRef(local, mine));
  assert.equal(
    mustGit(local, ['log', '-1', '--format=%s']).stdout.trim(),
    'local prompt-a',
  );
  assert.ok(!existsSync(join(local, 'remote-one.txt')), 'automated startup must not change the worktree');
});

test('push-upstream plus a reachable remote publishes ahead commits instead of displacing them', () => {
  const { originPath, local } = scratchClones();
  const mine = commitLocal(local, 'prompt-published');
  writeFileSync(join(local, 'base.txt'), 'dirty but publishable\n');
  const sink = noticeSink();

  const outcome = runStartupSync({
    git: gitRunner(local), ref: 'origin/master', cwd: local,
    publishPolicy: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    remoteReachable: true,
    log: () => {}, notify: sink.notify,
  });

  assert.equal(outcome.action, 'pushed');
  assert.equal(outcome.pushAttempt.attempted, true);
  assert.equal(outcome.pushAttempt.ok, true);
  assert.equal(outcome.salvageBranch, null);
  assert.equal(sink.notices.length, 0);
  assert.equal(mustGit(originPath, ['rev-parse', 'refs/heads/master']).stdout.trim(), mine, 'a real push reached the bare remote');
  assert.equal(readFileSync(join(local, 'base.txt'), 'utf8'), 'dirty but publishable\n', 'push-first does not touch uncommitted work');
});

test('a failed eligible push falls through to the unchanged dirty-tree salvage path and loud notice', () => {
  const { upstream, local } = scratchClones();
  publishUpstream(upstream, 'remote-diverged');
  const mine = commitLocal(local, 'prompt-salvaged');
  writeFileSync(join(local, 'base.txt'), 'dirty local overlay\n');
  const sink = noticeSink();
  const patchPath = join(scratchRoot, 'uncommitted-6442.patch');

  const outcome = runStartupSync({
    git: gitRunner(local), ref: 'origin/master', cwd: local,
    nowIso: '2026-08-16T01:43:47.000Z',
    publishPolicy: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    remoteReachable: true,
    patchPath,
    log: () => {}, notify: sink.notify,
  });

  assert.equal(outcome.pushAttempt.attempted, true);
  assert.equal(outcome.pushAttempt.ok, false);
  assert.equal(outcome.plannedAction, 'reset');
  assert.ok(outcome.salvageBranch);
  assert.ok(reachableFromAnyRef(local, mine));
  assert.equal(sink.notices.length, 1);
  assert.equal(sink.notices[0].commitCount, 1);
  assert.equal(sink.notices[0].salvageBranch, outcome.salvageBranch);
  assert.equal(sink.notices[0].patchPath, patchPath);
  assert.deepEqual(sink.notices[0].commitShas, [mine]);
  const operatorNotice = buildSalvageOperatorNotice(sink.notices[0]);
  assert.match(operatorNotice.title, /RESTART MOVED YOUR WORK/);
  assert.match(operatorNotice.summary, /moved 1 unpushed commit off master/);
  assert.match(operatorNotice.salvageLabel, new RegExp(outcome.salvageBranch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(operatorNotice.patchLabel, `Uncommitted-work patch: ${patchPath}`);
  assert.deepEqual(operatorNotice.recoveryCommands.map(item => item.label), [
    'Restore displaced commits',
    'Restore uncommitted work',
  ]);
  assert.equal(operatorNotice.recoveryCommands[0].command, `git cherry-pick ${mine}`);
});

test('commit-only policy never pushes and still creates the salvage ref and displacement notice', () => {
  const { local } = scratchClones();
  const mine = commitLocal(local, 'commit-only');
  writeFileSync(join(local, 'base.txt'), 'dirty commit-only overlay\n');
  const sink = noticeSink();
  const calls = [];
  const real = gitRunner(local);
  const outcome = runStartupSync({
    git: (args, options) => { calls.push(args); return real(args, options); },
    ref: 'origin/master', cwd: local,
    publishPolicy: { mode: 'commit-only', remote: 'origin', branch: 'master' },
    log: () => {}, notify: sink.notify,
  });

  assert.equal(outcome.pushAttempt.attempted, false);
  assert.equal(calls.some(args => args[0] === 'push'), false);
  assert.ok(outcome.salvageBranch);
  assert.ok(reachableFromAnyRef(local, mine));
  assert.equal(sink.notices[0].commitCount, 1);
  assert.equal(sink.notices[0].salvageBranch, outcome.salvageBranch);
});

test('with no unpushed commits startup reports a fast-forward action without moving HEAD', () => {
  const { upstream, local } = scratchClones();
  publishUpstream(upstream, 'remote-one');

  const headBefore = mustGit(local, ['rev-parse', 'HEAD']).stdout.trim();
  const indexBefore = indexBytes(local);
  const logs = [];
  const sink = noticeSink();
  const outcome = runStartupSync({
    git: gitRunner(local), ref: 'origin/master', cwd: local,
    nowIso: '2026-08-06T23:07:33.000Z', log: m => logs.push(m), notify: sink.notify,
  });

  assert.equal(outcome.action, 'operator-action-required');
  assert.equal(outcome.plannedAction, 'fast-forward');
  assert.equal(outcome.operatorAction.command, 'git merge --ff-only origin/master');
  assert.equal(outcome.salvageBranch, null);
  assert.deepEqual(branches(local).filter(name => name.startsWith('salvage/')), []);
  assert.equal(sink.notices.length, 0, 'no work set aside → no notification');
  assert.equal(mustGit(local, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.deepEqual(indexBytes(local), indexBefore, 'automated startup must leave the canonical index byte-identical');
  assert.ok(!existsSync(join(local, 'remote-one.txt')), 'automated startup must not change the worktree');
});

test('an already-synced checkout is a no-op', () => {
  const { local } = scratchClones();
  const before = mustGit(local, ['rev-parse', 'HEAD']).stdout.trim();
  const outcome = runStartupSync({
    git: gitRunner(local), ref: 'origin/master', cwd: local, log: () => {}, notify: () => {},
  });
  assert.equal(outcome.action, 'noop');
  assert.equal(mustGit(local, ['rev-parse', 'HEAD']).stdout.trim(), before);
});

// ── bounded: a timeout skips the reset, never the salvage ───────────────────
test('a fetch timeout skips the sync entirely and moves no ref', () => {
  const { local } = scratchClones();
  const mine = commitLocal(local, 'prompt-a');
  const real = gitRunner(local);

  const outcome = runStartupSync({
    git: (args, options) => (args[0] === 'fetch'
      ? { ok: false, stdout: '', stderr: 'timed out', timedOut: true }
      : real(args, options)),
    ref: 'origin/master', cwd: local, log: () => {}, notify: () => {},
  });

  assert.equal(outcome.action, 'skip-reset');
  assert.equal(outcome.reason, 'fetch-failed');
  assert.equal(mustGit(local, ['rev-parse', 'HEAD']).stdout.trim(), mine, 'HEAD must not move');
});

test('a salvage that fails aborts the sync — the reset is skipped, not the salvage', () => {
  const { upstream, local } = scratchClones();
  publishUpstream(upstream, 'remote-one');
  const mine = commitLocal(local, 'prompt-a');
  const real = gitRunner(local);
  const logs = [];

  const outcome = runStartupSync({
    git: (args, options) => (args[0] === 'branch'
      ? { ok: false, stdout: '', stderr: 'salvage branch could not be created', timedOut: true }
      : real(args, options)),
    ref: 'origin/master', cwd: local, log: m => logs.push(m), notify: () => {},
  });

  assert.equal(outcome.action, 'skip-reset');
  assert.equal(outcome.reason, 'salvage-failed');
  assert.equal(mustGit(local, ['rev-parse', 'HEAD']).stdout.trim(), mine, 'HEAD must not move');
  assert.ok(logs.some(line => line.includes('SALVAGE FAILED')));
});

// ── durable notice hand-off ────────────────────────────────────────────────
test('salvage notices survive to the next boot and are drained exactly once', () => {
  const home = mkdtempSync(join(scratchRoot, 'orbit-6066-home-'));
  fixtureRoots.add(home);
  const noticePath = salvageNoticePath(home);

  recordSalvageNotice({ type: 'startup-git-salvage', commitCount: 2, salvageBranch: 'salvage/startup-reset-x', ref: 'origin/master' }, { noticePath });
  recordSalvageNotice({ type: 'startup-git-salvage', commitCount: 1, salvageBranch: 'salvage/startup-reset-y', ref: 'origin/master' }, { noticePath });
  assert.ok(existsSync(noticePath));
  assert.equal(readFileSync(noticePath, 'utf8').trim().split('\n').length, 2);

  const drained = consumeSalvageNotices({ noticePath });
  assert.equal(drained.length, 2);
  assert.equal(drained[0].salvageBranch, 'salvage/startup-reset-x');
  assert.equal(consumeSalvageNotices({ noticePath }).length, 0, 'draining twice must not replay');
  assert.match(describeSalvageNotice(drained[1]), /restart moved 1 unpushed commit off the canonical branch/i);
  assert.match(describeSalvageNotice(drained[1]), /Salvage ref: salvage\/startup-reset-y/);
  const operatorNotice = buildSalvageOperatorNotice(drained[1]);
  assert.equal(operatorNotice.patchLabel, 'Uncommitted-work patch: none created');
  assert.equal(operatorNotice.recoveryCommands.length, 1);
});
