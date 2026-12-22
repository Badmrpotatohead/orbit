import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve('.');
const testRoot = join(repoRoot, '.orbit', 'tmp', `release-self-build-5503-${process.pid}`);
const primaryRoot = join(testRoot, 'primary');
const releaseBuildRoot = join(testRoot, 'release-builds');
const gatePath = join(testRoot, 'allow-build');
const finishPath = join(testRoot, 'allow-finish');
process.env.ORBIT_CONFIG_DIR = join(testRoot, 'orbit-config');

mkdirSync(join(primaryRoot, 'scripts'), { recursive: true });
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });

const queue = await import('../src/queue.js');
const buildRunner = await import('../src/modules/build-runner.js');
const selfBuilds = await import('../src/modules/release-self-build.js');
const releaseCommands = await import('../src/modules/release-command.js');

await queue.initQueue();

function git(args, cwd = primaryRoot) {
  const env = { ...process.env };
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) delete env[key];
  return String(execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env })).trim();
}

function waitFor(check, message, timeoutMs = 10_000) {
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      try {
        const value = check();
        if (value) return resolveWait(value);
      } catch (err) {
        return rejectWait(err);
      }
      if (Date.now() - started > timeoutMs) return rejectWait(new Error(message));
      setTimeout(tick, 25);
    };
    tick();
  });
}

function targetForHost() {
  if (process.platform === 'win32') return { id: 'win', platform: 'win' };
  if (process.platform === 'darwin') return { id: 'mac', platform: 'mac' };
  return null;
}

test.after(() => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch {}
});

test('Phase 1 gate: dirty primary and active queue stay isolated behind the host-scoped release lock', async (t) => {
  const hostTarget = targetForHost();
  if (!hostTarget) return t.skip(`self-build host ${process.platform} is unsupported`);

  writeFileSync(join(primaryRoot, 'package.json'), JSON.stringify({
    name: 'orbit-self-build-fixture',
    version: '1.0.0',
    type: 'module',
    // Declared so this fixture is a genuine Electron desktop release, which is
    // what selects Orbit's native dependency bootstrap for the host target.
    devDependencies: { electron: '32.0.0' },
  }, null, 2), 'utf8');
  writeFileSync(join(primaryRoot, 'package-lock.json'), JSON.stringify({
    name: 'orbit-self-build-fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'orbit-self-build-fixture', version: '1.0.0' } },
  }, null, 2), 'utf8');
  writeFileSync(join(primaryRoot, 'staged.txt'), 'committed-staged', 'utf8');
  writeFileSync(join(primaryRoot, 'unstaged.txt'), 'committed-unstaged', 'utf8');
  writeFileSync(join(primaryRoot, 'scripts', 'deps.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    mkdirSync('node_modules', { recursive: true });
    writeFileSync('node_modules/.orbit-build-specific', process.env.ORBIT_RELEASE_BUILD_ID);
    writeFileSync('runtime-probe-environment.json', JSON.stringify({
      electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
      nodePath: process.env.NODE_PATH,
      hasNodePath: Object.hasOwn(process.env, 'NODE_PATH'),
    }));
    process.stdout.write('ORBIT_ELECTRON_RUNTIME={"electronVersion":"fixture"}\\n');
    if (process.env.ELECTRON_RUN_AS_NODE !== '1'
        || !Object.hasOwn(process.env, 'NODE_PATH')
        || process.env.NODE_PATH !== '') {
      setInterval(() => {}, 1_000);
    }
  `, 'utf8');
  writeFileSync(join(primaryRoot, 'scripts', 'build.mjs'), `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    while (!existsSync(${JSON.stringify(gatePath)})) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    writeFileSync('build-evidence.json', JSON.stringify({
      cwd: process.cwd(),
      staged: readFileSync('staged.txt', 'utf8'),
      unstaged: readFileSync('unstaged.txt', 'utf8'),
      sawUntracked: existsSync('untracked.txt'),
      npmCache: process.env.npm_config_cache,
      electronBuilderCache: process.env.ELECTRON_BUILDER_CACHE,
      temp: process.env.TMP,
      buildId: process.env.ORBIT_RELEASE_BUILD_ID,
    }));
    while (!existsSync(${JSON.stringify(finishPath)})) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
  `, 'utf8');
  writeFileSync(join(primaryRoot, 'scripts', 'fail.mjs'), `
    process.stderr.write('intentional isolated build failure\\n');
    process.exitCode = 7;
  `, 'utf8');

  git(['init']);
  git(['config', 'user.name', 'Orbit Test']);
  git(['config', 'user.email', 'orbit-test@example.invalid']);
  git(['config', 'core.autocrlf', 'false']);
  mkdirSync(join(testRoot, 'empty-hooks'), { recursive: true });
  git(['config', 'core.hooksPath', join(testRoot, 'empty-hooks')]);
  git(['add', '.']);
  const fixtureTree = git(['write-tree']);
  const fixtureCommit = git(['commit-tree', fixtureTree, '-m', 'fixture']);
  git(['update-ref', 'HEAD', fixtureCommit]);
  const expectedPinnedCommit = git(['rev-parse', 'HEAD']).toLowerCase();

  writeFileSync(join(primaryRoot, 'staged.txt'), 'live-staged-change', 'utf8');
  git(['add', 'staged.txt']);
  writeFileSync(join(primaryRoot, 'unstaged.txt'), 'live-unstaged-change', 'utf8');
  writeFileSync(join(primaryRoot, 'untracked.txt'), 'live-untracked-change', 'utf8');
  const stagedIndexBefore = git(['show', ':staged.txt']);
  const unstagedDiffBefore = git(['diff', '--', 'unstaged.txt']);

  const db = queue.getDb();
  db.prepare("INSERT INTO prompts (project, content, status) VALUES ('orbit', 'unrelated queue row', 'pending')").run();
  const authority = releaseCommands.releaseCommandAuthority(primaryRoot);
  const config = {
    commandRecords: {},
    targets: {
      [hostTarget.id]: {
        platform: hostTarget.platform,
        kind: 'installer',
        dependencyCommand: 'node scripts/deps.mjs',
        buildCommand: 'node scripts/build.mjs',
        artifacts: ['build-evidence.json'],
        commandRecords: {
          build: {
            recordVersion: 1,
            role: 'targetBuild',
            spec: releaseCommands.createReleaseExecSpec({
              executable: 'node',
              args: ['scripts/build.mjs'],
              authority,
              label: 'Typed isolated self-build fixture',
            }),
            migration: {
              classifierVersion: 1,
              state: 'migrated_exec_active',
              role: 'targetBuild',
              sourceField: `targets.${hostTarget.id}.buildCommand`,
              sourceDigest: 'typed-self-build-fixture',
              legacy: { original: null },
              originPlatform: authority.platform,
              reasonCodes: ['explicit_test_fixture'],
            },
          },
        },
      },
    },
  };
  const dependencyBootstrapFn = async ({ runCommand, worktreePath, env, timeoutMs, persistEvidence }) => {
    const dependency = await runCommand(
      { executable: 'node', args: ['scripts/deps.mjs'] },
      worktreePath,
      {
        env: { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
        timeoutMs: Math.min(timeoutMs, 1_000),
        label: 'electron-runtime-probe',
      },
    );
    assert.equal(dependency.exitCode, 0);
    assert.match(dependency.stdout, /ORBIT_ELECTRON_RUNTIME=/);
    const evidence = {
      dependencyBootstrapCommand: 'npm ci --ignore-scripts',
      dependencyBootstrapStatus: 'verified',
      scriptsDisabled: true,
      modules: ['better-sqlite3', 'keytar', 'node-pty'].map(moduleName => ({
        moduleName,
        verificationOutcome: 'passed',
        resolvedPathInsideWorktree: true,
      })),
    };
    persistEvidence(evidence);
    return evidence;
  };

  const first = buildRunner.startReleaseBuild({
    project: 'orbit-self-build-fixture',
    projectRoot: primaryRoot,
    target: hostTarget.id,
    config,
    db,
    sourceRef: 'HEAD',
    timeoutMs: 10_000,
    releaseBuildRoot,
    isolatedSelfBuild: true,
    dependencyBootstrapFn,
  });
  assert.equal(first.ok, true);
  assert.match(first.buildId, /^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  assert.equal(first.status, 'preparing');

  const building = await waitFor(
    () => {
      const row = selfBuilds.getSelfBuildRecord(first.buildId, { db });
      if (row?.phase === 'failed') {
        throw new Error(`first self-build failed before building: ${row.terminal_failure_reason}`);
      }
      return row?.phase === 'building' ? row : null;
    },
    'first self-build never reached building',
  );
  assert.equal(building.pinned_commit, expectedPinnedCommit);
  assert.equal(building.host_platform, process.platform);
  first.worktreePath = building.worktree_path;
  assert.notEqual(resolve(building.worktree_path), resolve(primaryRoot));
  assert.equal(git(['rev-parse', 'HEAD'], building.worktree_path).toLowerCase(), expectedPinnedCommit);
  assert.deepEqual(
    JSON.parse(readFileSync(join(building.worktree_path, 'runtime-probe-environment.json'), 'utf8')),
    { electronRunAsNode: '1', nodePath: '', hasNodePath: true },
  );
  const heldLock = db.prepare('SELECT * FROM release_build_locks WHERE owner_build_id = ?').get(first.buildId);
  assert.equal(heldLock.capability, selfBuilds.RELEASE_BUILD_CAPABILITY);
  assert.equal(heldLock.host_identity, building.host_identity);
  assert.equal(heldLock.lock_key, selfBuilds.getReleaseLockKey(building.host_identity));

  const second = buildRunner.startReleaseBuild({
    project: 'orbit-self-build-fixture',
    projectRoot: primaryRoot,
    target: hostTarget.id,
    config,
    db,
    sourceRef: 'HEAD',
    timeoutMs: 10_000,
    releaseBuildRoot,
    isolatedSelfBuild: true,
  });
  assert.equal(second.ok, false);
  assert.equal(second.statusCode, 409);
  assert.match(second.error, /release build is already active/i);
  assert.equal(selfBuilds.getSelfBuildRecord(second.buildId, { db }).phase, 'failed');

  const opposite = hostTarget.id === 'win'
    ? { id: 'mac', platform: 'mac', spoofedHostPlatform: 'darwin' }
    : { id: 'win', platform: 'win', spoofedHostPlatform: 'win32' };
  const recordsBeforeSpoof = db.prepare('SELECT COUNT(*) AS count FROM self_builds').get().count;
  const spoofed = buildRunner.startReleaseBuild({
    project: 'orbit-self-build-fixture',
    projectRoot: primaryRoot,
    target: opposite.id,
    platform: opposite.id,
    hostPlatform: opposite.spoofedHostPlatform,
    config: {
      targets: {
        [opposite.id]: {
          platform: opposite.platform,
          dependencyCommand: 'node scripts/deps.mjs',
          buildCommand: 'node scripts/build.mjs',
          commandRecords: config.targets[hostTarget.id].commandRecords,
        },
      },
    },
    db,
    releaseBuildRoot,
    isolatedSelfBuild: true,
  });
  assert.equal(spoofed.ok, false);
  assert.match(spoofed.error, /does not match host platform/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM self_builds').get().count, recordsBeforeSpoof);

  writeFileSync(gatePath, 'continue', 'utf8');
  const evidence = await waitFor(
    () => existsSync(join(first.worktreePath, 'build-evidence.json'))
      ? JSON.parse(readFileSync(join(first.worktreePath, 'build-evidence.json'), 'utf8'))
      : null,
    'isolated build evidence was not written',
  );
  assert.equal(resolve(evidence.cwd), resolve(first.worktreePath));
  assert.equal(evidence.staged, 'committed-staged');
  assert.equal(evidence.unstaged, 'committed-unstaged');
  assert.equal(evidence.sawUntracked, false);
  assert.equal(evidence.buildId, first.buildId);
  assert.equal(existsSync(join(first.worktreePath, 'node_modules', '.orbit-build-specific')), true);
  for (const isolatedPath of [evidence.npmCache, evidence.electronBuilderCache, evidence.temp]) {
    assert.equal(resolve(isolatedPath).startsWith(resolve(join(releaseBuildRoot, first.buildId))), true);
    assert.equal(resolve(isolatedPath).startsWith(resolve(primaryRoot)), false);
  }
  writeFileSync(finishPath, 'continue', 'utf8');
  const finished = await waitFor(
    () => {
      const row = buildRunner.getBuild(first.buildId, { db });
      return row?.status !== 'running' ? row : null;
    },
    'first self-build command did not finish',
  );
  assert.equal(finished.status, 'succeeded', finished.verify_output || selfBuilds.getSelfBuildRecord(first.buildId, { db })?.terminal_failure_reason || 'self-build failed');
  await first.promise;

  const completed = selfBuilds.getSelfBuildRecord(first.buildId, { db });
  assert.equal(completed.phase, 'verified');
  assert.ok(completed.verified_at);
  assert.equal(JSON.parse(completed.verification_report_json).contract, 'none');
  assert.ok(completed.artifact_root);
  assert.equal(JSON.parse(completed.artifact_manifest_json).entries[0].source_relative_path, 'build-evidence.json');
  assert.ok(completed.finished_at);
  assert.ok(completed.process_pid > 0);
  assert.match(completed.process_identity, new RegExp(`:${completed.process_pid}:`));
  assert.equal(JSON.parse(completed.dependency_bootstrap_evidence).dependencyBootstrapStatus, 'verified');
  assert.throws(
    () => selfBuilds.transitionSelfBuild({ db, buildId: first.buildId, from: 'dependencies_ready', to: 'building' }),
    /was not in expected phase dependencies_ready/,
  );

  assert.equal(existsSync(first.worktreePath), false);
  assert.equal(existsSync(join(releaseBuildRoot, first.buildId)), false);

  assert.equal(readFileSync(join(primaryRoot, 'staged.txt'), 'utf8'), 'live-staged-change');
  assert.equal(readFileSync(join(primaryRoot, 'unstaged.txt'), 'utf8'), 'live-unstaged-change');
  assert.equal(readFileSync(join(primaryRoot, 'untracked.txt'), 'utf8'), 'live-untracked-change');
  assert.equal(git(['show', ':staged.txt']), stagedIndexBefore);
  assert.equal(git(['diff', '--', 'unstaged.txt']), unstagedDiffBefore);
  assert.match(git(['status', '--porcelain']), /untracked\.txt/);
  assert.equal(db.prepare("SELECT status FROM prompts WHERE content = 'unrelated queue row'").get().status, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM release_build_locks').get().count, 0);

  const failedConfig = {
    ...config,
    targets: {
      [hostTarget.id]: {
        ...config.targets[hostTarget.id],
        commandRecords: {
          build: {
            ...config.targets[hostTarget.id].commandRecords.build,
            spec: releaseCommands.createReleaseExecSpec({
              executable: 'node',
              args: ['scripts/fail.mjs'],
              authority,
              label: 'Intentional isolated build failure',
            }),
          },
        },
      },
    },
  };
  const failedBuild = buildRunner.startReleaseBuild({
    project: 'orbit-self-build-fixture',
    projectRoot: primaryRoot,
    target: hostTarget.id,
    config: failedConfig,
    db,
    sourceRef: expectedPinnedCommit,
    timeoutMs: 10_000,
    releaseBuildRoot,
    isolatedSelfBuild: true,
    dependencyBootstrapFn,
  });
  assert.equal(failedBuild.ok, true);
  await failedBuild.promise;
  const failedRow = await waitFor(
    () => {
      const row = buildRunner.getBuild(failedBuild.buildId, { db });
      return row?.status === 'failed' ? row : null;
    },
    'intentional isolated failure did not finish',
  );
  assert.equal(failedRow.status, 'failed');
  assert.equal(existsSync(join(releaseBuildRoot, failedBuild.buildId)), false);
  assert.equal(readFileSync(join(primaryRoot, 'staged.txt'), 'utf8'), 'live-staged-change');
  assert.equal(readFileSync(join(primaryRoot, 'unstaged.txt'), 'utf8'), 'live-unstaged-change');
  assert.equal(readFileSync(join(primaryRoot, 'untracked.txt'), 'utf8'), 'live-untracked-change');

  const unverified = selfBuilds.createSelfBuildRequest({
    db,
    legacyBuildId: 990_000_000 + process.pid,
    target: hostTarget.id,
    pinnedCommit: expectedPinnedCommit,
    artifactSpec: {
      schema_version: 1,
      artifacts: [{
        source_relative_path: 'build-evidence.json',
        destination_relative_path: 'build-evidence.json',
        role: 'release_artifact',
        required: true,
      }],
    },
  });
  selfBuilds.transitionSelfBuild({ db, buildId: unverified.build_id, from: 'requested', to: 'locked' });
  selfBuilds.transitionSelfBuild({
    db,
    buildId: unverified.build_id,
    from: 'locked',
    to: 'pinned',
    fields: { pinned_commit: expectedPinnedCommit },
  });
  selfBuilds.transitionSelfBuild({
    db,
    buildId: unverified.build_id,
    from: 'pinned',
    to: 'worktree_created',
    fields: { worktree_path: join(releaseBuildRoot, 'unverified-fixture') },
  });
  assert.throws(
    () => selfBuilds.transitionSelfBuild({ db, buildId: unverified.build_id, from: 'worktree_created', to: 'dependencies_ready' }),
    /independently verified/i,
  );
});
