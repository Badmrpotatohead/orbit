import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  __buildSourceImmutabilityInternals,
  registerBuildSourceCheckout,
} from '../src/build-source-immutability.js';
import { cleanupReleaseWorktree, createReleaseWorktree } from '../src/modules/release-self-build.js';
import { protectedAppend } from '../src/protected-write.js';
import { getReleaseVersion, setPackageVersion } from '../src/routes/release.js';

const scratchRoot = resolve('.orbit', 'tmp', `build-source-immutability-6565-${process.pid}`);
const gitEnvironment = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
for (const key of Object.keys(gitEnvironment)) {
  if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)$/.test(key)) delete gitEnvironment[key];
}

function git(cwd, args) {
  return String(execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: gitEnvironment,
  })).trim();
}

function createSource(name) {
  const root = join(scratchRoot, name);
  mkdirSync(root, { recursive: true });
  git(root, ['init', '--initial-branch=main']);
  git(root, ['config', 'user.name', 'Build Source Test']);
  git(root, ['config', 'user.email', 'build-source@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  const hooks = join(root, '.git', 'empty-hooks');
  mkdirSync(hooks, { recursive: true });
  git(root, ['config', 'core.hooksPath', hooks]);
  writeFileSync(join(root, 'package.json'), '{\n  "name": "fixture",\n  "version": "1.2.3"\n}\n');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log\n');
  writeFileSync(join(root, 'source.txt'), 'committed source\n');
  git(root, ['add', '--', 'package.json', 'COMPLETION_LOG.md', 'source.txt']);
  git(root, ['commit', '-m', 'fixture source']);
  return root;
}

test.before(() => mkdirSync(scratchRoot, { recursive: true }));
test.afterEach(() => __buildSourceImmutabilityInternals.resetForTests());
test.after(() => rmSync(scratchRoot, { recursive: true, force: true }));

test('planning reads and completion writers leave a registered build-source checkout byte-for-byte clean', async () => {
  const source = createSource('planning');
  const packagePath = join(source, 'package.json');
  const logPath = join(source, 'COMPLETION_LOG.md');
  const before = {
    head: git(source, ['rev-parse', 'HEAD']),
    status: git(source, ['status', '--porcelain=v1']),
    pkg: readFileSync(packagePath),
    log: readFileSync(logPath),
  };
  registerBuildSourceCheckout(source, { source: 'test-release-config' });

  assert.equal(await getReleaseVersion(source, {
    commandRecords: { version: { executable: 'definitely-must-not-run' } },
  }), '1.2.3');

  const warnings = [];
  const originalError = console.error;
  console.error = message => warnings.push(String(message));
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.throws(
        () => protectedAppend({ path: logPath, content: '\nforbidden\n', classification: 'completion_log' }),
        error => error?.code === 'ERR_BUILD_SOURCE_CHECKOUT_IMMUTABLE',
      );
    }
  } finally {
    console.error = originalError;
  }
  assert.throws(
    () => setPackageVersion(source, '1.2.4'),
    error => error?.code === 'ERR_BUILD_SOURCE_CHECKOUT_IMMUTABLE',
  );

  assert.equal(warnings.filter(line => line.includes('protected-write:completion_log:append')).length, 1);
  assert.equal(git(source, ['rev-parse', 'HEAD']), before.head);
  assert.equal(git(source, ['status', '--porcelain=v1']), before.status);
  assert.deepEqual(readFileSync(packagePath), before.pkg);
  assert.deepEqual(readFileSync(logPath), before.log);

  const isolated = join(source, '.worktrees', 'isolated-build');
  mkdirSync(isolated, { recursive: true });
  writeFileSync(join(isolated, 'package.json'), readFileSync(packagePath));
  assert.equal(setPackageVersion(isolated, '1.2.4'), '1.2.4');
});

test('success, failure, and cancellation cleanup remove only owned isolated worktrees', () => {
  const source = createSource('cleanup');
  writeFileSync(join(source, 'source.txt'), 'user edit that must survive\n');
  const sourceStatus = git(source, ['status', '--porcelain=v1']);
  const sourceBytes = readFileSync(join(source, 'source.txt'));
  const pinnedCommit = git(source, ['rev-parse', 'HEAD']);
  const releaseRoot = join(scratchRoot, 'release-builds');

  for (const disposition of ['succeeded', 'failed', 'cancelled']) {
    const isolated = createReleaseWorktree({
      projectRoot: source,
      buildId: disposition,
      pinnedCommit,
      releaseRoot,
    });
    assert.equal(git(isolated.worktreePath, ['rev-parse', 'HEAD']), pinnedCommit);
    writeFileSync(join(isolated.worktreePath, 'transient-output.txt'), disposition);
    const cleanup = cleanupReleaseWorktree(isolated);
    assert.equal(cleanup.ok, true, cleanup.error || cleanup.diagnostics?.join('; '));
    assert.equal(existsSync(isolated.worktreePath), false);
    assert.equal(existsSync(isolated.buildRoot), false);
    assert.deepEqual(readFileSync(join(source, 'source.txt')), sourceBytes);
    assert.equal(git(source, ['status', '--porcelain=v1']), sourceStatus);
  }
});

test('PC and Mac isolated jobs resolve and report one exact immutable source identity', () => {
  const source = createSource('cross-platform');
  const pinnedCommit = git(source, ['rev-parse', 'HEAD']);
  const releaseRoot = join(scratchRoot, 'cross-platform-builds');
  const identities = {};

  for (const platform of ['pc', 'mac']) {
    const isolated = createReleaseWorktree({
      projectRoot: source,
      buildId: platform,
      pinnedCommit,
      releaseRoot,
    });
    identities[platform] = git(isolated.worktreePath, ['rev-parse', 'HEAD']);
    assert.equal(cleanupReleaseWorktree(isolated).ok, true);
  }

  assert.equal(identities.pc, pinnedCommit);
  assert.equal(identities.mac, pinnedCommit);
  assert.equal(identities.pc, identities.mac);
});

test('tagged Dispatch uses immutable release tags without suppressing integration completion projection', () => {
  const routeSource = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
  const relaySource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const projection = readFileSync(new URL('../src/worktree-run-integration.js', import.meta.url), 'utf8');

  assert.match(routeSource, /publishRequestedReleaseTag/);
  assert.match(routeSource, /sourceRef:\s*versionRecord \? `refs\/tags\/\$\{versionRecord\.tag\}`/);
  assert.match(routeSource, /isolatedSelfBuild:\s*!!versionRecord/);
  assert.match(relaySource, /\['fetch', 'origin', 'tag', releaseTag\]/);
  assert.match(relaySource, /sourceRef:\s*`refs\/tags\/\$\{releaseTag\}`/);
  assert.match(relaySource, /isolatedSelfBuild:\s*!requestedAction/);
  assert.doesNotMatch(routeSource, /publishCrossNodeBuildSource|sourceUpstreamRef/);
  assert.doesNotMatch(relaySource, /syncCrossNodeBuildTarget|unpackBuildSourceSnapshot|snapshotPayload/);
  assert.doesNotMatch(projection, /isBuildSourceCheckout\(projectRoot\)/);
  assert.match(projection, /let integrationWorktree = null;/);
});
