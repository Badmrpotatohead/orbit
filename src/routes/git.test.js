// Run: node --test src/routes/git.test.js
// Coverage for refresh-vs-cache behavior in /git/:project/status:
//   1. Cached status is reused when refresh is absent.
//   2. ?refresh=true bypasses the cache and re-runs the live status loader.
//   3. The status response advertises no-store so browsers do not keep stale data.

import test from 'node:test';
import { createGitTabUpdates } from '../git-tab-update.js';
import assert from 'node:assert/strict';

import { gitCommandFailure, mountGitRoutes, pullWithCompletionLogSafePath, stashAllAndPull } from './git.js';

function createMockApp() {
  const routes = { get: [], post: [], patch: [], delete: [] };
  return {
    routes,
    get(path, ...mw) { routes.get.push({ path, mw }); },
    post(path, ...mw) { routes.post.push({ path, mw }); },
    patch(path, ...mw) { routes.patch.push({ path, mw }); },
    delete(path, ...mw) { routes.delete.push({ path, mw }); },
  };
}

function createRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(name, value) {
      this.headers[String(name).toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('git command failures preserve a bounded, useful git error message', () => {
  const stderr = 'error: Your local changes to the following files would be overwritten by merge:\n        docs/conflict.md\nPlease commit your changes or stash them before you merge.';
  const failure = gitCommandFailure('git pull', { code: 1, stderr, stdout: 'fetch output' }, 'Pull failed.', {
    blockingFiles: ['docs/conflict.md', 'package-lock.json'],
  });

  assert.match(failure.message, /local changes would be overwritten by merge/i);
  assert.match(failure.message, /docs\/conflict\.md/);
  assert.match(failure.message, /Review & Commit/);
  assert.doesNotMatch(failure.message, /discard/i);
  assert.deepEqual(failure.pullBlockedByLocalChanges, { files: ['docs/conflict.md'], remainingFileCount: 0 });
  assert.equal(failure.error, 'Pull failed.');
  assert.equal(failure.code, 'GIT_COMMAND_FAILED');
  assert.equal(failure.command, 'git pull');
  assert.equal(failure.exitCode, 1);
  assert.equal(failure.stderr, stderr);
  assert.equal(failure.stdout, 'fetch output');

  assert.equal(gitCommandFailure('git checkout', { code: 1, stderr: '', stdout: '' }, 'Checkout failed.').message, 'Checkout failed.');
  assert.equal(gitCommandFailure('git checkout', { code: 1, stderr: `fatal: ${'x'.repeat(1000)}`, stdout: '' }, 'Checkout failed.').message.length, 600);
});

test('pull reports non-exempt dirty files without widening the completion-log stash path', async () => {
  const mergeRefusal = {
    code: 1,
    stdout: '',
    stderr: 'error: Your local changes to the following files would be overwritten by merge:\n        docs/conflict.md\nPlease commit your changes or stash them before you merge.',
  };
  const calls = [];
  const result = await pullWithCompletionLogSafePath({
    cwd: 'C:\\repo',
    args: ['pull', '--no-rebase'],
    runGit: async (args) => {
      calls.push(args);
      if (args.join(' ') === 'status --porcelain') return { code: 0, stdout: ' M docs/conflict.md\n M package-lock.json\n', stderr: '' };
      if (args[0] === 'pull') return mergeRefusal;
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    },
    resolveExemptConflict: async () => ({ resolved: false }),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.blockingFiles, ['docs/conflict.md']);
  assert.equal(calls.some(args => args[0] === 'stash'), false, 'source changes must never be auto-stashed');
});

test('pull failures parse tracked and untracked collision blocks, including nested filenames and CRLF', () => {
  const stderr = 'error: Your local changes to the following files would be overwritten by merge:\r\n\tsrc/modified.js\r\nPlease commit your changes or stash them before you merge.\r\nerror: The following untracked working tree files would be overwritten by merge:\r\n\tnew folder/nested/file.txt\r\n\tnotes.md\r\nPlease move or remove them before you merge.\r\nAborting';
  const failure = gitCommandFailure('git pull', { code: 1, stderr }, 'Pull failed.', { blockingFiles: ['unrelated.md', 'new folder/'] });
  assert.deepEqual(failure.pullBlockedByLocalChanges, {
    files: ['src/modified.js', 'new folder/nested/file.txt', 'notes.md'], remainingFileCount: 0,
  });
  assert.match(failure.message, /Stash All & Pull/);
  assert.equal(gitCommandFailure('git checkout', { code: 1, stderr }, 'Checkout failed.').pullBlockedByLocalChanges, undefined);
  assert.equal(gitCommandFailure('git pull', { code: 1, stderr: 'fatal: network unavailable' }, 'Pull failed.', { blockingFiles: ['dirty.md'] }).pullBlockedByLocalChanges, undefined);
});

test('untracked collision becomes a pull blocker even without a supplied dirty-file inventory', async () => {
  const stderr = 'error: The following untracked working tree files would be overwritten by merge:\n\tnew/nested/file.txt\nPlease move or remove them before you merge.\nAborting';
  const pull = await pullWithCompletionLogSafePath({
    cwd: 'C:\\repo', args: ['pull', '--no-rebase'],
    runGit: async args => args[0] === 'status'
      ? { code: 0, stdout: '?? new/\n', stderr: '' }
      : { code: 1, stdout: '', stderr },
    resolveExemptConflict: async () => ({ resolved: false }),
  });
  assert.deepEqual(pull.blockingFiles, ['new/nested/file.txt']);
  assert.deepEqual(gitCommandFailure('git pull', pull.result, 'Pull failed.').pullBlockedByLocalChanges,
    { files: ['new/nested/file.txt'], remainingFileCount: 0 });
  const many = Array.from({ length: 15 }, (_, i) => `\tfile-${i}.txt`).join('\n');
  const bounded = gitCommandFailure('git pull', { code: 1, stderr: `error: The following untracked working tree files would be overwritten by merge:\n${many}\nAborting` }, 'Pull failed.');
  assert.equal(bounded.pullBlockedByLocalChanges.files.length, 12);
  assert.equal(bounded.pullBlockedByLocalChanges.remainingFileCount, 3);
});

test('pull still stashes and restores when completion logs are the only dirty files', async () => {
  const calls = [];
  let restored = false;
  const result = await pullWithCompletionLogSafePath({
    cwd: 'C:\\repo',
    args: ['pull', '--no-rebase'],
    runGit: async (args) => {
      calls.push(args);
      if (args.join(' ') === 'status --porcelain') return { code: 0, stdout: ' M COMPLETION_LOG.md\n M COMPLETION_LOG.archive.md\n', stderr: '' };
      if (args[0] === 'stash' || args[0] === 'pull') return { code: 0, stdout: 'ok\n', stderr: '' };
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    },
    withStashOperation: async (_cwd, work) => work(),
    restoreStash: async () => { restored = true; return { success: true }; },
  });

  assert.equal(result.ok, true);
  assert.equal(calls.some(args => args[0] === 'stash'), true);
  assert.equal(calls.some(args => args[0] === 'pull'), true);
  assert.equal(restored, true);
});

function createStashAllPullGit({ pullCode = 0, status = ' M tracked.js\n?? new-file.txt\n' } = {}) {
  const calls = [];
  const stashSha = 'a'.repeat(40);
  let stashRefReads = 0;
  const runGit = async (args) => {
    calls.push(args);
    const command = args.join(' ');
    if (command === 'status --porcelain') return { code: 0, stdout: status, stderr: '' };
    if (command === 'rev-parse --verify --quiet refs/stash') {
      stashRefReads += 1;
      return stashRefReads === 1
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 0, stdout: `${stashSha}\n`, stderr: '' };
    }
    if (args[0] === 'stash' && args[1] === 'push') return { code: 0, stdout: 'Saved working directory\n', stderr: '' };
    if (args[0] === 'stash' && args[1] === 'list') {
      return { code: 0, stdout: `stash@{0}\x1f${stashSha}\x1fOn main: [orbit-autostash origin=git-tab-stash-all-pull]\n`, stderr: '' };
    }
    if (args[0] === 'pull') {
      return pullCode === 0
        ? { code: 0, stdout: 'Already up to date.\n', stderr: '' }
        : { code: pullCode, stdout: '', stderr: 'remote pull failed' };
    }
    throw new Error(`Unexpected command: ${command}`);
  };
  return { calls, runGit, stashSha };
}

test('explicit stash-all pull saves tracked and untracked files, pulls, and restores transactionally', async () => {
  const mock = createStashAllPullGit();
  let restoreArgs = null;
  const result = await stashAllAndPull({
    cwd: 'C:\\repo',
    runGit: mock.runGit,
    withStashOperation: async (_cwd, work) => work(),
    restoreStash: async (args) => {
      restoreArgs = args;
      return { success: true, restoredFiles: ['tracked.js', 'new-file.txt'] };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.stashed, true);
  assert.deepEqual(result.files, ['tracked.js', 'new-file.txt']);
  assert.deepEqual(mock.calls.find(args => args[0] === 'stash' && args[1] === 'push').slice(0, 3), ['stash', 'push', '--include-untracked']);
  assert.match(mock.calls.find(args => args[0] === 'stash' && args[1] === 'push').join(' '), /origin=git-tab-stash-all-pull/);
  assert.deepEqual(mock.calls.find(args => args[0] === 'pull'), ['pull', '--no-rebase']);
  assert.equal(restoreArgs.stashRef, 'stash@{0}');
});

test('explicit stash-all pull restores user work when pull fails', async () => {
  const mock = createStashAllPullGit({ pullCode: 1 });
  let restored = false;
  const result = await stashAllAndPull({
    cwd: 'C:\\repo',
    runGit: mock.runGit,
    withStashOperation: async (_cwd, work) => work(),
    restoreStash: async () => { restored = true; return { success: true, restoredFiles: ['tracked.js', 'new-file.txt'] }; },
  });

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'pull');
  assert.equal(result.workRestored, true);
  assert.equal(restored, true);
});

test('explicit stash-all pull preserves precise recovery evidence when restoration fails', async () => {
  const mock = createStashAllPullGit();
  const result = await stashAllAndPull({
    cwd: 'C:\\repo',
    runGit: mock.runGit,
    withStashOperation: async (_cwd, work) => work(),
    restoreStash: async () => ({
      success: false,
      code: 'STASH_CONFLICT',
      stashRef: 'stash@{0}',
      stashSha: mock.stashSha,
      conflictedFiles: ['tracked.js'],
      error: 'Stash restore has content conflicts.',
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'restore-after-pull');
  assert.equal(result.recovery.stashRef, 'stash@{0}');
  assert.equal(result.recovery.stashSha, mock.stashSha);
  assert.deepEqual(result.recovery.conflictedFiles, ['tracked.js']);
  assert.equal(mock.calls.some(args => args[0] === 'stash' && args[1] === 'drop'), false, 'the recovery path must not drop the stash');
});

test('explicit stash-all pull preserves the labelled stash when both pull and restoration fail', async () => {
  const mock = createStashAllPullGit({ pullCode: 1 });
  const result = await stashAllAndPull({
    cwd: 'C:\\repo',
    runGit: mock.runGit,
    withStashOperation: async (_cwd, work) => work(),
    restoreStash: async () => ({
      success: false,
      code: 'STASH_UNTRACKED_UNSAFE',
      stashRef: 'stash@{0}',
      stashSha: mock.stashSha,
      unsafeUntrackedFiles: ['new-file.txt'],
      error: 'An untracked path already exists after the failed pull.',
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'restore-after-pull-failure');
  assert.equal(result.recovery.stashSha, mock.stashSha);
  assert.deepEqual(result.recovery.unsafeUntrackedFiles, ['new-file.txt']);
  assert.equal(result.workRestored, undefined);
});

test('explicit stash-all pull does not create an empty stash for a clean worktree', async () => {
  const calls = [];
  const result = await stashAllAndPull({
    cwd: 'C:\\repo',
    runGit: async (args) => {
      calls.push(args);
      if (args.join(' ') === 'status --porcelain') return { code: 0, stdout: '', stderr: '' };
      if (args[0] === 'pull') return { code: 0, stdout: 'ok\n', stderr: '' };
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    },
    withStashOperation: async (_cwd, work) => work(),
  });

  assert.equal(result.ok, true);
  assert.equal(result.stashed, false);
  assert.equal(calls.some(args => args[0] === 'stash'), false);
});

test('explicit stash-all pull reports stash lock rejection without running git', async () => {
  let ranGit = false;
  const result = await stashAllAndPull({
    cwd: 'C:\\repo',
    runGit: async () => { ranGit = true; return { code: 0 }; },
    withStashOperation: async () => ({ success: false, code: 'STASH_BUSY', error: 'Another stash operation is already running.' }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'lock');
  assert.equal(ranGit, false);
});

async function invokeRoute(route, req, res) {
  let index = 0;
  const next = async () => {
    const middleware = route.mw[index++];
    if (middleware) await middleware(req, res, next);
  };
  await next();
}

function mountStashAllPullRoute(overrides = {}) {
  const app = createMockApp();
  const slug = overrides.slug || 'unit-stash-all-pull-route';
  mountGitRoutes({
    app,
    runGit: overrides.runGit || (async () => ({ code: 0, stdout: '', stderr: '' })),
    _gitProjectPath: overrides._gitProjectPath || (() => 'C:\\repo'),
    isAllowlistedGitProjectPath: overrides.isAllowlistedGitProjectPath || (() => true),
    requireLocalhost: overrides.requireLocalhost || ((_req, _res, next) => next()),
    validateGitBranchName: async () => ({ ok: true }),
    validateGitFilePath: async () => ({ ok: true }),
    safeFinalizeGitPush: async () => ({ ok: true }),
    conflictState: new Map(),
    refreshConflictState: async () => {},
    config: overrides.config || { projects: { [slug]: { status: 'active' } } },
    _queuePausedReasons: new Map(),
    setQueuePauseState: () => {},
    broadcastDeployEvent: () => {},
    reconcileStaleStashPauseWithLiveGit: async () => {},
    ensureGitIndexWritableForRoute: overrides.ensureGitIndexWritableForRoute,
    gitTabUpdatesForRoute: overrides.gitTabUpdatesForRoute,
    invalidateGitCacheForRoute: overrides.invalidateGitCacheForRoute,
    invalidateStashCachesForRoute: overrides.invalidateStashCachesForRoute,
  });
  return { app, slug, route: app.routes.post.find(entry => entry.path === '/api/git/:project/stash-all-pull') };
}

test('legacy stash-all URL preserves localhost/build guards and redirects without running Git', async () => {
  let localhostChecks = 0;
  const build = mountStashAllPullRoute({ slug: 'build-only-project',
    requireLocalhost: (_req, _res, next) => { localhostChecks++; return next(); },
    config: { projects: { 'build-only-project': { role: 'build-only' } } },
  });
  const buildRes = createRes();
  await invokeRoute(build.route, { params: { project: build.slug }, body: {} }, buildRes);
  assert.equal(localhostChecks, 1);
  assert.equal(buildRes.statusCode, 409);
  let gitCalls = 0;
  const mounted = mountStashAllPullRoute({ runGit: async () => { gitCalls++; throw new Error('unexpected Git'); } });
  const res = createRes();
  res.redirect = (code, url) => { res.statusCode = code; res.location = url; };
  await invokeRoute(mounted.route, { params: { project: mounted.slug }, body: {} }, res);
  assert.equal(res.statusCode, 307);
  assert.equal(res.location, `/git/${mounted.slug}/pull`);
  assert.equal(gitCalls, 0);
});

test('running Update suppresses dirty snapshots and repeated POSTs share its operation', async () => {
  const updates = createGitTabUpdates();
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const cwd = 'C:/fake-busy-update';
  const operation = updates.start(cwd, { branch: 'main', execute: async args => {
    if (args[0] === 'merge') await gate;
    return { status: 0, stdout: '' };
  } });
  let readCalls = 0;
  const mounted = mountStashAllPullRoute({ _gitProjectPath: () => cwd,
    gitTabUpdatesForRoute: updates,
    runGit: async () => { readCalls++; throw new Error('must not sample an active merge'); },
  });
  const statusRoute = mounted.app.routes.get.find(route => route.path === '/git/:project/status');
  const status = createRes();
  await invokeRoute(statusRoute, { params: { project: mounted.slug }, query: { refresh: 'true' } }, status);
  assert.equal(status.body.update.state, 'running');
  assert.equal(status.body.dirty, undefined);
  assert.equal(status.body.staged, undefined);
  assert.equal(readCalls, 0);
  const pullRoute = mounted.app.routes.post.find(route => route.path === '/git/:project/pull');
  const response = createRes();
  await invokeRoute(pullRoute, { route: { path: pullRoute.path }, params: { project: mounted.slug }, body: {} }, response);
  assert.equal(response.statusCode, 202);
  assert.equal(response.body.update.state, 'running');
  assert.equal(updates.get(cwd), operation);
  finish();
  await operation.done;
  assert.equal(operation.state, 'succeeded');
});

test('git status refresh bypasses cache and returns fresh state', async () => {
  const app = createMockApp();
  const slug = 'unit-git-refresh-test';
  const snapshots = [
    { status: '', aheadBehind: '0 0' },
    { status: 'M  staged.txt\0 M modified.txt\0?? untracked.txt\0', aheadBehind: '1 2' },
  ];
  let snapshotIndex = 0;
  let runGitCalls = 0;

  const runGit = async (args) => {
    runGitCalls += 1;
    const command = args.join(' ');
    const snapshot = snapshots[snapshotIndex];

    if (command === 'rev-parse --git-dir') return { code: 0, stdout: '.git\n', stderr: '' };
    if (command === 'symbolic-ref --quiet --short HEAD') return { code: 0, stdout: 'main\n', stderr: '' };
    if (command === 'status --porcelain=v1 -z --ignore-submodules=all') return { code: 0, stdout: snapshot.status, stderr: '' };
    if (command === 'rev-parse --is-shallow-repository') return { code: 0, stdout: 'false\n', stderr: '' };
    if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') return { code: 0, stdout: 'origin/main\n', stderr: '' };
    if (command === 'rev-list --left-right --count HEAD...origin/main') return { code: 0, stdout: `${snapshot.aheadBehind}\n`, stderr: '' };

    return { code: 1, stdout: '', stderr: `unexpected git command: ${command}` };
  };

  mountGitRoutes({
    app,
    runGit,
    _gitProjectPath: () => 'C:\\repo',
    isAllowlistedGitProjectPath: () => true,
    getProjectDisplayName: () => 'Orbit',
    requireLocalhost: (_req, _res, next) => next(),
    validateGitBranchName: async () => ({ ok: true }),
    validateGitFilePath: async () => ({ ok: true }),
    safeFinalizeGitPush: async () => ({ ok: true }),
    conflictState: new Map(),
    refreshConflictState: async () => {},
    config: { projects: { [slug]: { status: 'active' } } },
    isAgentActive: () => false,
    _queuePausedReasons: new Map(),
    setQueuePauseState: () => {},
    broadcastDeployEvent: () => {},
    reconcileStaleStashPauseWithLiveGit: async () => {},
  });

  const route = app.routes.get.find(r => r.path === '/git/:project/status');
  assert.ok(route, 'status route must be registered');

  const handler = route.mw[0];
  const req = { params: { project: slug }, query: { refresh: 'true' } };

  const firstRes = createRes();
  await handler(req, firstRes, () => {});
  assert.equal(firstRes.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(firstRes.body.branch, 'main');
  assert.equal(firstRes.body.stagedCount, 0);
  assert.equal(firstRes.body.modifiedCount, 0);
  assert.equal(firstRes.body.untrackedCount, 0);
  const firstRunGitCalls = runGitCalls;
  assert.ok(firstRunGitCalls > 0, 'first request should hit the live git loader');

  const cachedRes = createRes();
  await handler({ params: { project: slug }, query: {} }, cachedRes, () => {});
  assert.equal(runGitCalls, firstRunGitCalls, 'cached request should not re-run git status');
  assert.equal(cachedRes.body.stagedCount, 0);
  assert.equal(cachedRes.body.behind, null, 'no tracked upstream must not be presented as up to date');

  snapshotIndex = 1;
  const refreshRes = createRes();
  await handler({ params: { project: slug }, query: { refresh: 'true' } }, refreshRes, () => {});
  assert.equal(refreshRes.headers['cache-control'], 'no-store, max-age=0');
  assert.ok(runGitCalls > firstRunGitCalls, 'refresh=true should re-run git status');
  assert.equal(refreshRes.body.stagedCount, 1);
  assert.equal(refreshRes.body.modifiedCount, 1);
  assert.equal(refreshRes.body.untrackedCount, 1);
  assert.equal(refreshRes.body.ahead, null);
  assert.equal(refreshRes.body.behind, null);
  assert.equal(refreshRes.body.remoteHealth.fetchStatus.ok, false);
});

test('sidebar dirty ignores routine bookkeeping but retains real source changes', async () => {
  const app = createMockApp();
  const slug = 'unit-git-sidebar-dirty-test';
  let status = ' M COMPLETION_LOG.md\0 M AGENTS.md\0';

  const runGit = async (args) => {
    const command = args.join(' ');
    if (command === 'rev-parse --git-dir') return { code: 0, stdout: '.git\n', stderr: '' };
    if (command === 'symbolic-ref --quiet --short HEAD') return { code: 0, stdout: 'main\n', stderr: '' };
    if (command === 'status --porcelain=v1 -z --ignore-submodules=all') return { code: 0, stdout: status, stderr: '' };
    if (command === 'rev-parse --is-shallow-repository') return { code: 0, stdout: 'false\n', stderr: '' };
    if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') return { code: 0, stdout: 'origin/main\n', stderr: '' };
    if (command === 'rev-list --left-right --count HEAD...origin/main') return { code: 0, stdout: '0 0\n', stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected git command: ${command}` };
  };

  mountGitRoutes({
    app,
    runGit,
    _gitProjectPath: () => 'C:\\repo',
    isAllowlistedGitProjectPath: () => true,
    getProjectDisplayName: () => 'Orbit',
    requireLocalhost: (_req, _res, next) => next(),
    validateGitBranchName: async () => ({ ok: true }),
    validateGitFilePath: async () => ({ ok: true }),
    safeFinalizeGitPush: async () => ({ ok: true }),
    conflictState: new Map(),
    refreshConflictState: async () => {},
    config: { projects: { [slug]: { status: 'active' } } },
    isAgentActive: () => false,
    _queuePausedReasons: new Map(),
    setQueuePauseState: () => {},
    broadcastDeployEvent: () => {},
    reconcileStaleStashPauseWithLiveGit: async () => {},
  });

  const handler = app.routes.get.find(route => route.path === '/git/:project/status').mw[0];
  const routineOnlyRes = createRes();
  await handler({ params: { project: slug }, query: { refresh: 'true' } }, routineOnlyRes, () => {});
  assert.equal(routineOnlyRes.body.dirty, true, 'the full Git status retains routine changes');
  assert.equal(routineOnlyRes.body.sidebarDirty, false, 'routine bookkeeping does not light the sidebar dot');

  status = ' M COMPLETION_LOG.md\0 M src/server.js\0';
  const sourceChangeRes = createRes();
  await handler({ params: { project: slug }, query: { refresh: 'true' } }, sourceChangeRes, () => {});
  assert.equal(sourceChangeRes.body.dirty, true);
  assert.equal(sourceChangeRes.body.sidebarDirty, true, 'a real source change lights the sidebar dot');
});

test('branch listing preserves a non-current first name and reads only real upstream fields', async () => {
  const app = createMockApp();
  const slug = 'unit-git-branches-test';
  const runGit = async (args) => {
    const command = args.join(' ');
    if (command === 'rev-parse --git-dir') return { code: 0, stdout: '.git\n', stderr: '' };
    if (command === 'branch -vv') {
      return {
        code: 0,
        stdout: '  backup/blc-stash-20260703 da06718 On master: [orbit-autostash queue=8148 ...]\n* master                    d5765a6 [origin/master] [BLC] Prompt #1098 ...\n  subject-brackets          abcd123 A subject [not-tracking]\n',
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: `unexpected git command: ${command}` };
  };

  mountGitRoutes({
    app,
    runGit,
    _gitProjectPath: () => 'C:\\repo',
    isAllowlistedGitProjectPath: () => true,
    getProjectDisplayName: () => 'Orbit',
    requireLocalhost: (_req, _res, next) => next(),
    validateGitBranchName: async () => ({ ok: true }),
    validateGitFilePath: async () => ({ ok: true }),
    safeFinalizeGitPush: async () => ({ ok: true }),
    conflictState: new Map(),
    refreshConflictState: async () => {},
    config: { projects: { [slug]: { status: 'active' } } },
    isAgentActive: () => false,
    _queuePausedReasons: new Map(),
    setQueuePauseState: () => {},
    broadcastDeployEvent: () => {},
    reconcileStaleStashPauseWithLiveGit: async () => {},
  });

  const handler = app.routes.get.find(route => route.path === '/git/:project/branches').mw[0];
  const res = createRes();
  await handler({ params: { project: slug }, query: {} }, res, () => {});

  assert.deepEqual(res.body, {
    isRepo: true,
    branches: [
      { name: 'backup/blc-stash-20260703', current: false, tracking: null },
      { name: 'master', current: true, tracking: 'origin/master' },
      { name: 'subject-brackets', current: false, tracking: null },
    ],
  });
});
