// Prompt #6516 — builds must never run against a checkout that is out of sync
// with origin. These tests drive real git repositories (a bare "origin" plus a
// clone) so the ahead/behind/fast-forward behaviour is proven against git
// itself, not against a mock of it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { checkOriginSync } from '../src/origin-sync-preflight.js';
import { checkShipPreflight } from '../src/ship-preflight.js';

// Orbit injects core.hooksPath through GIT_CONFIG_* env vars, which override
// per-repo config; without stripping them the host repo's commit/push hooks
// would fire inside these scratch repositories.
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)$/.test(key)) delete process.env[key];
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Origin Sync Test',
  GIT_AUTHOR_EMAIL: 'origin-sync@test.local',
  GIT_COMMITTER_NAME: 'Origin Sync Test',
  GIT_COMMITTER_EMAIL: 'origin-sync@test.local',
  GIT_TERMINAL_PROMPT: '0',
  MEMTRACE_PRECOMMIT: 'off',
};

function git(cwd, args) {
  return String(execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV })).trim();
}

function commit(cwd, name, body) {
  writeFileSync(join(cwd, name), body, 'utf8');
  git(cwd, ['add', '--', name]);
  git(cwd, ['commit', '-m', `add ${name}`]);
}

/** bare origin + two clones, so one clone can publish commits the other lacks. */
function makeWorld() {
  const scratch = resolve('.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'orbit-origin-sync-6516-'));
  const origin = join(root, 'origin.git');
  git(root, ['init', '--bare', '--initial-branch=main', 'origin.git']);
  // This machine sets a global core.hooksPath; scratch repos must not inherit
  // the host repo's hooks, so every repo here pins an empty hooks directory.
  const noHooks = join(root, 'no-hooks');
  const isolate = (repo) => git(repo, ['config', 'core.hooksPath', noHooks]);
  isolate(origin);

  const seed = join(root, 'seed');
  git(root, ['clone', origin, 'seed']);
  isolate(seed);
  writeFileSync(join(seed, 'base.txt'), 'base\n', 'utf8');
  writeFileSync(join(seed, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
  git(seed, ['add', '--', 'base.txt', 'COMPLETION_LOG.md']);
  git(seed, ['commit', '-m', 'seed checkout']);
  git(seed, ['push', '-u', 'origin', 'main']);

  const local = join(root, 'local');
  git(root, ['clone', origin, 'local']);
  isolate(local);
  const other = join(root, 'other');
  git(root, ['clone', origin, 'other']);
  isolate(other);
  return { root, origin, local, other, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function pushFromOther(world, name) {
  commit(world.other, name, `${name}\n`);
  git(world.other, ['push', 'origin', 'main']);
}

test('a checkout in sync with origin proceeds untouched', async () => {
  const world = makeWorld();
  try {
    const before = git(world.local, ['rev-parse', 'HEAD']);
    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini' });
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'in-sync');
    assert.equal(result.ahead, 0);
    assert.equal(result.behind, 0);
    assert.equal(git(world.local, ['rev-parse', 'HEAD']), before);
  } finally {
    world.cleanup();
  }
});

test('ahead 1 / behind 1 blocks the build and names both counts and the unpushed subjects', async () => {
  const world = makeWorld();
  try {
    commit(world.local, 'local-only.txt', 'local\n');
    pushFromOther(world, 'remote-only.txt');
    const head = git(world.local, ['rev-parse', 'HEAD']);

    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini' });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'ahead');
    assert.equal(result.ahead, 1);
    assert.equal(result.behind, 1);
    assert.match(result.error, /1 unpushed commit on mac-mini; 1 commit behind origin — push to origin before building\./);
    assert.match(result.error, /add local-only\.txt/);
    // Blocking must never mutate the checkout: no auto-push, no auto-merge.
    assert.equal(git(world.local, ['rev-parse', 'HEAD']), head);
    assert.equal(git(world.origin, ['rev-list', '--count', 'main']), '2');
  } finally {
    world.cleanup();
  }
});

test('behind-only fast-forwards to the fetched origin commit and then proceeds', async () => {
  const world = makeWorld();
  try {
    pushFromOther(world, 'remote-only.txt');
    const originHead = git(world.other, ['rev-parse', 'HEAD']);

    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini' });
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'pulled');
    assert.equal(result.behind, 1);
    assert.deepEqual(result.pulled.map(line => line.replace(/^\S+ /, '')), ['add remote-only.txt']);
    assert.equal(result.head, originHead);
    assert.equal(git(world.local, ['rev-parse', 'HEAD']), originHead);
    assert.equal(readFileSync(join(world.local, 'remote-only.txt'), 'utf8').replace(/\r\n/g, '\n'), 'remote-only.txt\n');

    // A second run over the now-updated checkout is a clean pass.
    const rerun = await checkOriginSync({ cwd: world.local, node: 'mac-mini' });
    assert.equal(rerun.kind, 'in-sync');
  } finally {
    world.cleanup();
  }
});

test('an uncommitted completion log does not block source sync and its bytes survive the fast-forward', async () => {
  const world = makeWorld();
  try {
    pushFromOther(world, 'remote-only.txt');
    const localLog = '# Completion Log\n\n## uncommitted projection\n';
    writeFileSync(join(world.local, 'COMPLETION_LOG.md'), localLog, 'utf8');

    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini' });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.kind, 'pulled');
    assert.equal(readFileSync(join(world.local, 'COMPLETION_LOG.md'), 'utf8'), localLog);
    assert.equal(readFileSync(join(world.local, 'remote-only.txt'), 'utf8').replace(/\r\n/g, '\n'), 'remote-only.txt\n');
  } finally {
    world.cleanup();
  }
});

test('two origin completion advances fast-forward exactly and leave the receiving checkout clean', async () => {
  const world = makeWorld();
  try {
    commit(world.other, 'COMPLETION_LOG.md', '# Completion Log\n\n## first projected row\n');
    git(world.other, ['push', 'origin', 'main']);
    writeFileSync(
      join(world.other, 'COMPLETION_LOG.md'),
      '# Completion Log\n\n## first projected row\n\n## second projected row\n',
      'utf8',
    );
    git(world.other, ['add', '--', 'COMPLETION_LOG.md']);
    git(world.other, ['commit', '-m', 'append second completion row']);
    git(world.other, ['push', 'origin', 'main']);
    const exactOriginCommit = git(world.other, ['rev-parse', 'HEAD']);

    const result = await checkOriginSync({ cwd: world.local, node: 'pc-builder' });

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'pulled');
    assert.equal(result.behind, 2);
    assert.equal(result.head, exactOriginCommit);
    assert.equal(git(world.local, ['rev-parse', 'HEAD']), exactOriginCommit);
    assert.equal(git(world.local, ['status', '--porcelain=v1']), '');
    const completionLog = readFileSync(join(world.local, 'COMPLETION_LOG.md'), 'utf8');
    assert.match(completionLog, /first projected row/);
    assert.match(completionLog, /second projected row/);
  } finally {
    world.cleanup();
  }
});

test('a read-only probe reports the behind state instead of mutating the checkout', async () => {
  const world = makeWorld();
  try {
    pushFromOther(world, 'remote-only.txt');
    const head = git(world.local, ['rev-parse', 'HEAD']);
    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini', autoPull: false });
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'behind');
    assert.equal(result.behind, 1);
    assert.match(result.message, /1 commit behind origin\/main on mac-mini; the build will fast-forward first\./);
    assert.equal(git(world.local, ['rev-parse', 'HEAD']), head);
  } finally {
    world.cleanup();
  }
});

test('a dirty working tree blocks before any fetch or merge touches the repo', async () => {
  const world = makeWorld();
  try {
    pushFromOther(world, 'remote-only.txt');
    writeFileSync(join(world.local, 'base.txt'), 'uncommitted edit\n', 'utf8');
    const dirtyBytes = readFileSync(join(world.local, 'base.txt'));
    const head = git(world.local, ['rev-parse', 'HEAD']);

    const commands = [];
    const result = await checkOriginSync({
      cwd: world.local,
      node: 'mac-mini',
      runGit: (args, cwd, options) => {
        commands.push(args[0]);
        return execGit(args, cwd, options);
      },
      fastForwardGit: () => assert.fail('a dirty tree must never be fast-forwarded'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'dirty');
    assert.match(result.error, /uncommitted changes/);
    assert.deepEqual(result.paths, ['base.txt']);
    assert.deepEqual(commands, ['status']);
    assert.equal(git(world.local, ['rev-parse', 'HEAD']), head);
    assert.deepEqual(readFileSync(join(world.local, 'base.txt')), dirtyBytes);
  } finally {
    world.cleanup();
  }

  function execGit(args, cwd, { timeoutMs = 30_000 } = {}) {
    try {
      return { status: 0, stdout: String(execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, timeout: timeoutMs })), stderr: '' };
    } catch (error) {
      return { status: error?.status ?? -1, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || error?.message || '') };
    }
  }
});

test('a failed fetch blocks the build and redacts credentials from the reason', async () => {
  const world = makeWorld();
  try {
    git(world.local, ['remote', 'set-url', 'origin', 'https://orbit:ghp_thisIsATotallyFakeSecretToken00@127.0.0.1:1/repo.git']);
    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini', timeoutMs: 15_000 });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'fetch-failed');
    assert.match(result.error, /could not reach origin\/main/);
    assert.match(result.error, /retry the build/);
    assert.doesNotMatch(result.error, /ghp_thisIsATotallyFakeSecretToken00/);
    assert.doesNotMatch(result.error, /orbit:ghp_/);
  } finally {
    world.cleanup();
  }
});

test('a branch with no upstream is reported as skipped rather than silently passed as synced', async () => {
  const world = makeWorld();
  try {
    git(world.local, ['checkout', '-b', 'no-upstream-branch']);
    const result = await checkOriginSync({ cwd: world.local, node: 'mac-mini' });
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'no-upstream');
    assert.equal(result.ahead, null);
  } finally {
    world.cleanup();
  }
});

test('checkShipPreflight fails the dirty check first and never reaches the origin gate', async () => {
  let calls = 0;
  const result = await checkShipPreflight({
    runGit: async () => ({ code: 0, stdout: ' M package.json\0' }),
    cwd: '/tmp/does-not-matter',
    originSync: async () => { calls += 1; return { ok: true, kind: 'in-sync' }; },
  });
  assert.equal(result.kind, 'dirty');
  assert.equal(calls, 0);
});

test('checkShipPreflight blocks a clean tree that is ahead of origin', async () => {
  const result = await checkShipPreflight({
    runGit: async () => ({ code: 0, stdout: '' }),
    cwd: '/tmp/does-not-matter',
    node: 'mac-mini',
    originSync: async () => ({ ok: false, kind: 'ahead', ahead: 3, behind: 1, error: '3 unpushed commits on mac-mini; 1 commit behind origin — push to origin before building.' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'origin-sync');
  assert.equal(result.originSync.ahead, 3);
  assert.match(result.error, /push to origin before building/);
});

test('checkShipPreflight reports the fast-forward it performed and still proceeds', async () => {
  const result = await checkShipPreflight({
    runGit: async () => ({ code: 0, stdout: '' }),
    cwd: '/tmp/does-not-matter',
    originSync: async () => ({ ok: true, kind: 'pulled', ahead: 0, behind: 2, message: 'fast-forwarded' }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.originSync.kind, 'pulled');
});

test('ship keeps its origin policy while relay builds fetch an exact published tag', async () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const release = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');

  // Path 1 — the local/direct /ship path, through checkShipPreflight. The
  // read-only probe must not pull; the shipping POST must.
  assert.match(server, /await checkShipPreflight\(\{\s*\n\s*runGit,\s*\n\s*cwd: resolve\(project\.path\),/);
  assert.match(server, /preflight\.kind === 'dirty' \|\| preflight\.kind === 'origin-sync'/);
  assert.match(server, /purpose: 'read-only', autoPull: false/);
  assert.match(server, /purpose: 'ship' \}\)/);

  // Relay builds fetch and verify an annotated release tag before the target
  // creates its isolated detached build workspace.
  const relay = server.slice(server.indexOf('async function _handleRelayBuildSend'));
  const relayGate = relay.indexOf("['fetch', 'origin', 'tag', releaseTag]");
  const relayStart = relay.indexOf('startReleaseBuild(');
  assert.ok(relayGate > 0 && relayGate < relayStart, 'relay build must fetch the release tag before starting the build');
  assert.match(relay.slice(relayGate, relayStart), /\['cat-file', '-t', `refs\/tags\/\$\{releaseTag\}`\]/);
  assert.match(relay, /sourceRef:\s*`refs\/tags\/\$\{releaseTag\}`/);
  assert.match(relay, /isolatedSelfBuild:\s*!requestedAction/);
  assert.doesNotMatch(relay, /syncCrossNodeBuildTarget|unpackBuildSourceSnapshot|snapshotPayload|sourceUpstreamRef/);

  // The local route keeps snapshot mode only for untagged compatibility builds.
  const buildRoute = release.slice(release.indexOf("app.post('/release/build/:project'"));
  assert.match(buildRoute, /snapshotBuild:\s*!versionRecord/);
  assert.match(buildRoute, /isolatedSelfBuild:\s*!!versionRecord/);
  assert.doesNotMatch(buildRoute, /checkOriginSync|resolvePinnedCommit/);
});
